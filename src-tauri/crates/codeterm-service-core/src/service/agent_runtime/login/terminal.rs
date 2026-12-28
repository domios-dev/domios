use super::{engine, forget, RuntimeLoginStatus, ServiceContext, Session};
use crate::multiplexer::{state::MultiplexerState, types::TabCloseReason};
use crate::service::shell_exec::ExecWaiter;
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};

#[derive(Clone)]
pub(super) struct Binding {
    pub tab: String,
    pty: String,
    generation: u64,
}

impl Binding {
    fn matches(
        &self,
        mux: &MultiplexerState,
        generation: impl FnOnce(&str) -> Option<u64>,
    ) -> bool {
        mux.get_tab(&self.tab).is_some_and(|tab| {
            tab.agent_type.is_none() && tab.pty_id.as_deref() == Some(self.pty.as_str())
        }) && generation(&self.pty) == Some(self.generation)
    }

    pub(super) fn live(&self, svc: &ServiceContext) -> bool {
        self.matches(&svc.mux.read(), |pty| {
            svc.pty
                .lock()
                .get_session(pty)
                .map(|session| session.generation)
        })
    }

    pub(super) fn close(&self, svc: &ServiceContext) {
        let _ =
            svc.close_tab_with_precondition(&self.tab, TabCloseReason::SpawnRollback, |mux, _| {
                self.matches(mux, |pty| {
                    svc.pty
                        .lock()
                        .get_session(pty)
                        .map(|session| session.generation)
                })
                .then_some(())
                .ok_or_else(|| "Sign-in terminal changed".into())
            });
    }
}

pub(super) async fn launch(
    svc: &ServiceContext,
    tab: &str,
    session: &Arc<Session>,
    command: Option<String>,
) -> Result<Value, String> {
    let command = command.ok_or("Terminal sign-in unsupported")?;
    let team = svc
        .mux
        .read()
        .get_tab(tab)
        .and_then(|target| target.team_id.clone())
        .ok_or("Terminal sign-in requires a Team utility shell")?;
    let expected = session.context.lock().clone();
    let login_id = session
        .login
        .lock()
        .login
        .as_ref()
        .and_then(|login| login.login_id.clone())
        .ok_or("Sign-in attempt unavailable")?;
    let owner = svc.clone();
    let target = tab.to_string();
    let launching = session.clone();
    let attempt = login_id.clone();
    let launched = tokio::task::spawn_blocking(move || {
        let handle = owner.spawn_tab(crate::service::spawn::SpawnTabSpec {
            creator_tab_id: Some(target),
            team_id: Some(team),
            title: Some("SignIn".into()),
            description: Some("Provider sign-in".into()),
            ..Default::default()
        })?;
        let mut binding = None;
        let prepared = (|| {
            owner.ensure_tab_pty_for_send(&handle.tab_id)?;
            let pty = owner.resolve_pty_id(&handle.tab_id)?;
            let generation = owner
                .pty
                .lock()
                .get_session(&pty)
                .ok_or("Sign-in terminal unavailable")?
                .generation;
            binding = Some(Binding {
                tab: handle.tab_id.clone(),
                pty: pty.clone(),
                generation,
            });
            if !crate::service::pty_io::await_shell_prompt(
                &owner.screen_state,
                &pty,
                Duration::from_secs(30),
            ) {
                return Err("Sign-in shell did not become ready".to_string());
            }
            if launching.gate.is_closed()
                || launching
                    .login
                    .lock()
                    .login
                    .as_ref()
                    .and_then(|login| login.login_id.as_deref())
                    != Some(attempt.as_str())
            {
                return Err("This sign-in has ended. Start again.".into());
            }
            let waiter = ExecWaiter::register(&pty);
            owner.send_shell_spawn_after_ready(&pty, &command)?;
            Ok(waiter)
        })();
        match prepared {
            Ok(waiter) => binding
                .map(|binding| (binding, waiter))
                .ok_or_else(|| "Sign-in terminal unavailable".to_string()),
            Err(error) => {
                if let Some(binding) = binding {
                    binding.close(&owner);
                }
                Err(error)
            }
        }
    })
    .await;
    let (binding, waiter) = match launched {
        Ok(Ok(launched)) => launched,
        _ => {
            forget(session);
            return Err("Terminal sign-in failed".into());
        }
    };
    let current = {
        let mut login = session.login.lock();
        let current = !session.gate.is_closed()
            && login
                .login
                .as_ref()
                .and_then(|login| login.login_id.as_deref())
                == Some(login_id.as_str());
        if current {
            login.terminal = Some(binding.clone());
        }
        current
    };
    if !current {
        let owner = svc.clone();
        let _ = tokio::task::spawn_blocking(move || binding.close(&owner)).await;
        return Err("This sign-in has ended. Start again.".into());
    }
    engine::publish(svc, tab, session);
    let utility = binding.tab.clone();
    let owner = svc.clone();
    let session = session.clone();
    let task: std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> =
        Box::pin(async move {
            let completion = waiter.wait(Duration::from_secs(600)).await;
            if completion.is_none() {
                let owner = owner.clone();
                let _ = tokio::task::spawn_blocking(move || binding.close(&owner)).await;
            }
            if session.gate.is_closed()
                || session.context.lock().epoch != expected.epoch
                || session
                    .login
                    .lock()
                    .login
                    .as_ref()
                    .and_then(|login| login.login_id.as_deref())
                    != Some(login_id.as_str())
            {
                return;
            }
            let Some(mut login) = session.login.lock().login.clone() else {
                return;
            };
            let success = completion.and_then(|completion| completion.exit_code()) == Some(0);
            login.status = if success {
                RuntimeLoginStatus::Completed
            } else {
                RuntimeLoginStatus::Failed
            };
            login.error =
                (!success).then(|| "Terminal sign-in did not finish. Start again.".into());
            super::apply(&owner, &session, expected.epoch, login);
        });
    crate::async_runtime::spawn(task);
    let mut reply = super::show(svc, tab)?;
    reply["tabId"] = json!(utility);
    Ok(reply)
}
