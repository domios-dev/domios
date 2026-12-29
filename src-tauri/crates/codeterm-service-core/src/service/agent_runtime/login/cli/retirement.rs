use super::*;

pub(super) struct Retirement {
    pub svc: Option<ServiceContext>,
    pub id: String,
    pub job_id: u64,
    pub completed: watch::Sender<bool>,
}

impl Drop for Retirement {
    fn drop(&mut self) {
        let Some(svc) = self.svc.take() else {
            return;
        };
        let changed = {
            let mut jobs = JOBS.lock();
            jobs.iter_mut()
                .find(|(_, job)| {
                    job.job_id == self.job_id && job.state["login"]["loginId"] == self.id
                })
                .and_then(|(tab, job)| {
                    if job.stop.is_none() {
                        return None;
                    }
                    job.stop = None;
                    job.input = None;
                    if job.state["login"]["status"] == "pending" {
                        job.state["login"]["status"] = json!("failed");
                        job.state["login"]["error"] =
                            json!("Sign-in ended before confirmation. Start again.");
                    }
                    if let Some(login) = job.state["login"].as_object_mut() {
                        for field in ["url", "userCode", "instructions"] {
                            login.remove(field);
                        }
                    }
                    if let Some(record) = job.code_submission.as_mut().filter(|record| {
                        matches!(
                            record.status,
                            CodeSubmissionStatus::Submitted | CodeSubmissionStatus::Accepted
                        )
                    }) {
                        record.status = CodeSubmissionStatus::Uncertain;
                        record.reason = Some(
                            "Sign-in ended before confirmation; the code was not replayed".into(),
                        );
                        job.state["codeSubmission"] =
                            serde_json::to_value(record).unwrap_or(Value::Null);
                    }
                    Some(tab.clone())
                })
        };
        RUNS.lock().retain(|_, run| run.job_id != self.job_id);
        if let Some(tab) = changed {
            publish(&svc, &tab);
        }
        drop(svc);
        self.completed.send_replace(true);
    }
}
