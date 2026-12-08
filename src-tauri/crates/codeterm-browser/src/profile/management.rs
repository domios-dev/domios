use super::{sanitize_profile_name, ProfileKind, ProfileLayout};

pub fn validate_named_profile(raw: &str) -> Result<&str, String> {
    if raw.is_empty() || sanitize_profile_name(raw) != raw {
        return Err("use a profile name of at most 40 letters, digits, - or _".into());
    }
    if ["clean", "attached"]
        .iter()
        .any(|reserved| raw.eq_ignore_ascii_case(reserved))
    {
        return Err(format!("profile name {raw} is reserved"));
    }
    Ok(raw)
}

/// Resolves `wanted` against `available`, always preferring an exact spelling before any folding.
pub fn match_profile_name(
    wanted: &str,
    available: &[String],
    case_insensitive: bool,
) -> Option<String> {
    if let Some(exact) = available.iter().find(|known| known.as_str() == wanted) {
        return Some(exact.clone());
    }
    if case_insensitive {
        return available
            .iter()
            .find(|known| known.eq_ignore_ascii_case(wanted))
            .cloned();
    }
    None
}

impl ProfileLayout {
    pub fn require_named(&self, raw: &str) -> Result<std::path::PathBuf, String> {
        let name = validate_named_profile(raw)?;
        let path = self.dir_for(&ProfileKind::Named { name: name.into() });
        let metadata = std::fs::symlink_metadata(&path)
            .map_err(|_| format!("profile {name} does not exist; ask the user to create it"))?;
        if !metadata.is_dir() || metadata.file_type().is_symlink() {
            return Err(format!("profile {name} must be a real profile directory"));
        }
        Ok(path)
    }

    /// Validates that `raw` exists and returns its canonical directory name on disk.
    pub fn resolve_named(&self, raw: &str) -> Result<String, String> {
        let name = validate_named_profile(raw)?;
        self.require_named(name)?;
        let available = self.list_named();
        Ok(
            match_profile_name(name, &available, crate::sweep::paths_case_insensitive())
                .unwrap_or_else(|| name.to_string()),
        )
    }

    pub fn create_named(&self, raw: &str) -> Result<(), String> {
        let name = validate_named_profile(raw)?;
        std::fs::create_dir_all(self.profiles_dir()).map_err(|error| error.to_string())?;
        std::fs::create_dir(self.profiles_dir().join(name))
            .map_err(|error| format!("could not create profile {name}: {error}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn renames_without_replacing_a_profile_and_keeps_its_data() {
        let root = tempfile::tempdir().unwrap();
        let layout = ProfileLayout::new(root.path().to_path_buf());
        crate::profile::create_named_profile(&layout, "Work")
            .await
            .unwrap();
        crate::profile::create_named_profile(&layout, "Keep")
            .await
            .unwrap();
        let data = layout.require_named("Work").unwrap().join("sample");
        std::fs::write(data, "profile data").unwrap();
        assert!(
            crate::profile::rename_named_profile(&layout, "Work", "Keep")
                .await
                .is_err()
        );
        crate::profile::rename_named_profile(&layout, "Work", "Studio")
            .await
            .unwrap();
        assert!(layout.require_named("Work").is_err());
        let moved = layout.require_named("Studio").unwrap().join("sample");
        assert_eq!(std::fs::read_to_string(moved).unwrap(), "profile data");
        assert!(layout.require_named("Keep").is_ok());
    }

    #[test]
    fn selecting_a_missing_profile_does_not_create_it() {
        let root = tempfile::tempdir().unwrap();
        let layout = ProfileLayout::new(root.path().to_path_buf());
        assert!(layout.require_named("missing").is_err());
        assert!(!layout.profiles_dir().exists());
        layout.create_named("Work").unwrap();
        assert!(layout.require_named("Work").is_ok());
        assert_eq!(layout.resolve_named("Work").unwrap(), "Work");
        if crate::sweep::paths_case_insensitive() {
            assert_eq!(layout.resolve_named("work").unwrap(), "Work");
        }
        assert!(layout.create_named("Work").is_err());
    }

    #[test]
    fn profile_name_matching_prefers_exact_spelling_when_both_cases_exist() {
        let both = vec!["Work".to_string(), "work".to_string()];
        assert_eq!(
            match_profile_name("work", &both, true).as_deref(),
            Some("work")
        );
        assert_eq!(
            match_profile_name("Work", &both, true).as_deref(),
            Some("Work")
        );
        assert_eq!(
            match_profile_name("WORK", &both, true).as_deref(),
            Some("Work")
        );
        assert_eq!(match_profile_name("WORK", &both, false), None);
        assert_eq!(
            match_profile_name("work", &both, false).as_deref(),
            Some("work")
        );
    }

    #[test]
    fn profile_management_rejects_reserved_and_transformed_names() {
        for name in [
            "",
            "clean",
            "Clean",
            "attached",
            "NUL",
            "../work",
            "work space",
            " work",
        ] {
            assert!(validate_named_profile(name).is_err(), "{name}");
        }
        assert!(validate_named_profile(&"a".repeat(41)).is_err());
        assert_eq!(validate_named_profile("Work-2_dev"), Ok("Work-2_dev"));
    }

    #[tokio::test]
    async fn deleting_an_inactive_profile_keeps_other_profiles() {
        let root = tempfile::tempdir().unwrap();
        let layout = ProfileLayout::new(root.path().to_path_buf());
        layout.create_named("DeleteMe").unwrap();
        layout.create_named("KeepMe").unwrap();
        super::super::delete_named_profile(&layout, "DeleteMe")
            .await
            .unwrap();
        assert!(layout.require_named("DeleteMe").is_err());
        assert!(layout.require_named("KeepMe").is_ok());
        assert!(super::super::delete_named_profile(&layout, "Missing")
            .await
            .is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_profile_symlink_is_not_selectable() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let layout = ProfileLayout::new(root.path().to_path_buf());
        std::fs::create_dir_all(layout.profiles_dir()).unwrap();
        std::os::unix::fs::symlink(outside.path(), layout.profiles_dir().join("Linked")).unwrap();
        assert!(layout.require_named("Linked").is_err());
    }
}
