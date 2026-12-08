use std::path::{Path, PathBuf};

use super::PluginSandbox;

impl PluginSandbox {
    fn path_under(roots: &[PathBuf], path: &str) -> bool {
        let Some(target) = codeterm_util::project_roots::canonical_target(Path::new(path)) else {
            return false;
        };
        roots.iter().any(|root| {
            codeterm_util::project_roots::canonical_target(root)
                .map(|r| target.starts_with(&r))
                .unwrap_or(false)
        })
    }

    fn origin_in(roots: &[PathBuf], path: &str) -> Option<PathBuf> {
        Path::new(path)
            .ancestors()
            .filter_map(|ancestor| {
                let canonical = std::fs::canonicalize(ancestor).ok()?;
                roots.iter().find(|root| **root == canonical).cloned()
            })
            .last()
    }

    fn project_origin(&self, path: &str) -> Option<&PathBuf> {
        Path::new(path)
            .ancestors()
            .filter_map(|ancestor| {
                let canonical = std::fs::canonicalize(ancestor).ok()?;
                self.project_read_roots
                    .iter()
                    .find(|root| **root == canonical)
            })
            .last()
    }

    pub(in crate::js_runtime) fn with_project_roots(
        mut self,
        roots: Vec<PathBuf>,
        granted: Vec<PathBuf>,
        grants_path: PathBuf,
    ) -> Self {
        self.project_write_roots = roots
            .iter()
            .filter(|root| granted.contains(root))
            .cloned()
            .collect();
        self.project_read_roots = roots;
        self.denied_writes.push(grants_path);
        self
    }

    pub(in crate::js_runtime) fn with_project_write_grant(mut self, enabled: bool) -> Self {
        self.project_write_grant_enabled = enabled;
        self
    }

    pub(in crate::js_runtime) fn can_read(&self, path: &str) -> bool {
        self.can_read_with(path, |context, path| context.read_access(path))
    }

    pub(in crate::js_runtime) fn can_canonicalize(&self, path: &str) -> bool {
        self.can_read_with(path, |context, path| context.canonical_access(path))
    }

    fn can_read_with(
        &self,
        path: &str,
        account_check: impl FnOnce(&crate::provider_account::InvocationContext, &Path) -> Option<bool>,
    ) -> bool {
        if self.is_denied_read(path) {
            self.record_denial();
            return false;
        }
        let account_access = crate::provider_account::current()
            .and_then(|context| account_check(&context, Path::new(path)));
        if account_access == Some(false) {
            self.record_denial();
            return false;
        }
        let allowed = if account_access == Some(true) {
            true
        } else if let Some(root) = self.project_origin(path) {
            Self::path_under(std::slice::from_ref(root), path)
        } else {
            let granted_read_roots = self.granted_read_roots.lock().clone();
            if let Some(root) = Self::origin_in(&granted_read_roots, path) {
                Self::path_under(std::slice::from_ref(&root), path)
            } else {
                self.unrestricted
                    || Self::path_under(&self.read_roots, path)
                    || Self::path_under(&self.project_read_roots, path)
                    || Self::path_under(&granted_read_roots, path)
            }
        };
        if !allowed {
            self.record_denial();
        }
        allowed
    }

    pub(in crate::js_runtime) fn can_write(&self, path: &str) -> bool {
        if crate::provider_account::current()
            .is_some_and(|context| context.write_denied(Path::new(path)))
        {
            self.record_denial();
            return false;
        }
        if !codeterm_decision::physical::effects_allowed() {
            self.record_denial();
            return false;
        }
        let target = codeterm_util::project_roots::canonical_target(Path::new(path));
        let denied = target.as_ref().is_some_and(|target| {
            self.denied_writes.iter().any(|denied| {
                codeterm_util::project_roots::canonical_target(denied).as_ref() == Some(target)
            })
        });
        let granted_write_roots = self.granted_write_roots.lock().clone();
        let allowed = !denied
            && if let Some(root) = self.project_origin(path) {
                (self.project_write_roots.contains(root)
                    || granted_write_roots
                        .iter()
                        .any(|granted| root.starts_with(granted)))
                    && Self::path_under(std::slice::from_ref(root), path)
            } else if Self::path_under(&self.project_read_roots, path) {
                Self::path_under(&self.project_write_roots, path)
                    || Self::path_under(&granted_write_roots, path)
            } else if let Some(root) = Self::origin_in(&granted_write_roots, path) {
                Self::path_under(std::slice::from_ref(&root), path)
            } else {
                self.unrestricted
                    || Self::path_under(&self.write_roots, path)
                    || Self::path_under(&granted_write_roots, path)
            };
        if !allowed {
            self.record_denial();
        }
        allowed
    }

    pub(in crate::js_runtime) fn project_write_allowed(&self, root: &str) -> bool {
        if !codeterm_decision::physical::effects_allowed() {
            return false;
        }
        let Ok(root) = codeterm_util::project_roots::canonical_root(root) else {
            return false;
        };
        if self.project_write_roots.contains(&root) {
            return true;
        }
        self.granted_write_roots
            .lock()
            .iter()
            .any(|granted| root.starts_with(granted))
    }
}
