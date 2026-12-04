use super::{
    member_key, member_presence, MemberPresence, PeerReport, RemoteMemberView, RemoteTeamMember,
    RemoteTeamPeer,
};
use crate::service::{AuthenticatedPlanCaller, MuxEmitCause, ServiceContext};
use serde_json::Value;

enum Change {
    View(RemoteTeamMember, RemoteMemberView),
    Gone(RemoteTeamMember),
}

impl ServiceContext {
    /// Applies one successful peer tab listing: refreshes what members show and
    /// removes those whose tab the peer confirms is gone.
    pub async fn reconcile_remote_members(
        &self,
        peer_id: &str,
        rows: &[Value],
        peer: &impl RemoteTeamPeer,
    ) -> Result<(), String> {
        let store = self.remote_teams.clone();
        let data = crate::service::blocking::run(move || store.snapshot()).await?;
        let mut changes = Vec::new();
        for (key, member) in &data.members {
            if member.peer_id != peer_id
                || member.finalized
                || data.closing_teams.contains(&member.team_id)
            {
                continue;
            }
            match member_presence(member, PeerReport::Listed(rows)) {
                MemberPresence::Live(view) if data.views.get(key) != Some(&view) => {
                    changes.push(Change::View(member.clone(), view));
                }
                MemberPresence::Unlisted => {
                    match super::teardown::probe_member(member, false, true, peer).await {
                        Ok(receipt) if receipt.outcome == "absent" => {
                            changes.push(Change::Gone(member.clone()));
                        }
                        Ok(_) => {}
                        Err(error) => log::debug!("remote member absence unconfirmed: {error}"),
                    }
                }
                _ => {}
            }
        }
        self.apply_remote_member_changes(changes).await
    }

    /// [`Self::reconcile_remote_members`] against the paired peer itself.
    pub(crate) async fn reconcile_paired_members(
        &self,
        peer_id: &str,
        rows: &[Value],
    ) -> Result<(), String> {
        let (_, peer) = self.remote_team_transport(peer_id)?;
        self.reconcile_remote_members(peer_id, rows, &peer).await
    }

    /// Reconciles every reachable peer of one Team; offline peers keep their members.
    pub async fn refresh_remote_team_members(&self, team: &str) -> Result<(), String> {
        let store = self.remote_teams.clone();
        let team = team.to_string();
        let members = crate::service::blocking::run(move || store.members_for_team(&team)).await?;
        let peers = members
            .into_iter()
            .filter(|member| !member.finalized)
            .map(|member| member.peer_id)
            .collect::<std::collections::BTreeSet<_>>();
        futures_util::future::join_all(peers.iter().map(|peer_id| async move {
            let result = async {
                let (_, client) = self.remote_team_peer(peer_id)?;
                let command = crate::mesh::types::RelayCommand {
                    method: "GET".into(),
                    path: "/api/tabs?local_only=true".into(),
                    body: Value::Null,
                    delivery_id: None,
                };
                let response = client.send_relay(&command).await.map_err(String::from)?;
                let Some(Value::Array(rows)) = response.data.filter(|_| response.ok) else {
                    return Err("peer returned no tab listing".to_string());
                };
                self.reconcile_paired_members(peer_id, &rows).await?;
                Ok::<(), String>(())
            }
            .await;
            if let Err(error) = result {
                log::debug!("remote Team members of {peer_id} not refreshed: {error}");
            }
        }))
        .await;
        Ok(())
    }

    /// A `tab describe` or `tab close` this machine relayed and the peer accepted.
    pub async fn note_relayed_member_command(
        &self,
        peer_id: &str,
        method: &str,
        path: &str,
        body: &Value,
    ) -> Result<(), String> {
        let Some((tab, verb)) = path
            .split('?')
            .next()
            .and_then(|path| path.strip_prefix("/api/tabs/"))
            .and_then(|rest| rest.split_once('/'))
            .filter(|(_, verb)| {
                method.eq_ignore_ascii_case("POST") && matches!(*verb, "describe" | "close")
            })
        else {
            return Ok(());
        };
        let key = member_key(peer_id, tab);
        let store = self.remote_teams.clone();
        let data = crate::service::blocking::run(move || store.snapshot()).await?;
        let Some(member) = data
            .members
            .get(&key)
            .filter(|member| !member.finalized && !data.closing_teams.contains(&member.team_id))
        else {
            return Ok(());
        };
        let change = if verb == "close" {
            Change::Gone(member.clone())
        } else {
            let Some(description) = body["description"].as_str() else {
                return Ok(());
            };
            let mut view = data
                .views
                .get(&key)
                .cloned()
                .unwrap_or_else(|| RemoteMemberView {
                    title: member.title.clone(),
                    description: None,
                    activity: None,
                });
            view.description = Some(description.trim().to_string()).filter(|text| !text.is_empty());
            Change::View(member.clone(), view)
        };
        self.apply_remote_member_changes(vec![change]).await
    }

    /// Drops a member by request, without asking its peer: the cleanup for a
    /// record whose peer cannot confirm anything. Team Orchestrator or owner only.
    pub async fn release_remote_team_member(
        &self,
        caller: AuthenticatedPlanCaller,
        team: &str,
        selector: &str,
    ) -> Result<Value, String> {
        {
            let mux = self.mux.read();
            if mux.get_team(team).is_none() {
                return Err(format!("Team {team} not found"));
            }
            super::origin::validate_actor(&mux, &caller)?;
            if let Some(id) = caller.tab_id.as_deref() {
                let anchors = mux
                    .get_tab(id)
                    .is_some_and(|tab| tab.anchors_team() && tab.team_id.as_deref() == Some(team));
                if !anchors {
                    return Err(format!(
                        "only the Orchestrator of Team {team} may release a member"
                    ));
                }
            }
        }
        let store = self.remote_teams.clone();
        let data = crate::service::blocking::run(move || store.snapshot()).await?;
        if data.closing_teams.contains(team) {
            return Err("remote Team membership is frozen for close".into());
        }
        let matches = data
            .members
            .iter()
            .filter(|(key, member)| {
                member.team_id == team
                    && (member.tab_id == selector
                        || selector == format!("mesh:{key}")
                        || member.title == selector
                        || data
                            .views
                            .get(*key)
                            .is_some_and(|view| view.title == selector))
            })
            .map(|(_, member)| member.clone())
            .collect::<Vec<_>>();
        let [member] = matches.as_slice() else {
            return Err(format!(
                "{} remote members of Team {team} match {selector}; name one mesh:<peer>/<tab> id from `team show`",
                matches.len()
            ));
        };
        let released = serde_json::json!({
            "ok": true, "team_id": team, "tab_id": member.tab_id, "peer": member.peer_id,
        });
        self.apply_remote_member_changes(vec![Change::Gone(member.clone())])
            .await?;
        Ok(released)
    }

    /// Roster pass over every Team that still holds remote members.
    pub async fn refresh_all_remote_team_members(&self) {
        let store = self.remote_teams.clone();
        let Ok(members) = crate::service::blocking::run(move || store.members()).await else {
            return;
        };
        let teams = members
            .into_iter()
            .filter(|member| !member.finalized)
            .map(|member| member.team_id)
            .collect::<std::collections::BTreeSet<_>>();
        for team in teams {
            if let Err(error) = self.refresh_remote_team_members(&team).await {
                log::debug!("remote Team {team} roster not refreshed: {error}");
            }
        }
    }

    async fn apply_remote_member_changes(&self, changes: Vec<Change>) -> Result<(), String> {
        if changes.is_empty() {
            return Ok(());
        }
        let store = self.remote_teams.clone();
        let (orchestrators, gone) = crate::service::blocking::run(move || {
            store.update(|data| {
                let mut orchestrators = std::collections::BTreeSet::new();
                let mut gone = Vec::new();
                for change in changes {
                    let (Change::View(member, _) | Change::Gone(member)) = &change;
                    let key = member_key(&member.peer_id, &member.tab_id);
                    // A transfer or Team close that won the race keeps its record.
                    if data.members.get(&key) != Some(member)
                        || data.closing_teams.contains(&member.team_id)
                    {
                        continue;
                    }
                    orchestrators.insert(member.orchestrator_tab_id.clone());
                    match change {
                        Change::View(_, view) => {
                            data.views.insert(key, view);
                        }
                        Change::Gone(member) => {
                            data.members.remove(&key);
                            data.views.remove(&key);
                            gone.push(member);
                        }
                    }
                }
                Ok((orchestrators, gone))
            })
        })
        .await?;
        for member in &gone {
            self.forget_remote_member_telemetry(&member.peer_id, &member.tab_id)
                .await?;
        }
        for orchestrator in &orchestrators {
            self.emit_remote_workers_changed(orchestrator);
        }
        if !orchestrators.is_empty() {
            self.emit_state_changed(MuxEmitCause::Team);
        }
        Ok(())
    }
}
