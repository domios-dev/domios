use super::*;

#[test]
fn launch_permission_capability_matches_native_and_js() {
    if require_plugins().is_none() {
        return;
    }
    let (native, js) = pair();
    let declared = js
        .launch_permission_capability()
        .expect("the plugin declares launch permissions");
    assert_eq!(
        native.launch_permission_capability(),
        Some(declared.clone())
    );
    for model in native.available_models() {
        assert!(
            declared.model_runs_unattended(&model.id).is_some(),
            "every catalogued model has a declared mode: {}",
            model.id
        );
    }
    // Every native command tool the agent may pick needs its own allow rule.
    assert!(declared.command_rule_formats.len() > 1);
    let allowed = js
        .launch_permission_capability()
        .unwrap()
        .allow_command_args(&["opaque command"]);
    assert_eq!(
        native
            .launch_permission_capability()
            .unwrap()
            .allow_command_args(&["opaque command"]),
        allowed
    );
    assert_eq!(
        allowed.len(),
        declared.command_rule_formats.len() * declared.allow_rule_args_format.len()
    );
    assert!(!declared.deny_native_subagent_args().is_empty());
}

#[test]
fn resume_quotes_only_args_a_shell_would_reinterpret() {
    if require_plugins().is_none() {
        return;
    }
    let (n, j) = pair();
    let spaced = "Rule(opaque token:*)";
    let params = crate::provider::AgentResumeParams {
        cwd: None,
        context_files: None,
        tool_less_instructions_path: None,
        session_id: "abc-def-123-456".into(),
        skip_permissions: false,
        host_owned: Default::default(),
        agent_name: None,
        system_prompt: None,
        instance_id: None,
        args: vec!["--flag".into(), spaced.into()],
    };
    let quoted = codeterm_util::shell::ShellSyntax::quote(spaced);
    for (label, command) in [
        (
            "native",
            n.build_resume_command_with_context(&params).unwrap(),
        ),
        ("js", j.build_resume_command_with_context(&params).unwrap()),
    ] {
        assert!(
            command.contains(&format!(" --flag {quoted}")),
            "{label}: {command}"
        );
    }
}

#[test]
fn starter_frame_native_argument_matches_native_and_js() {
    if require_plugins().is_none() {
        return;
    }
    let (native, js) = pair();
    let params = AgentLaunchParams {
        task: Some("opaque task".into()),
        starter_prompt: crate::provider::StarterPrompt::AssignedTask,
        ..Default::default()
    };
    let expected = native.starter_prompt_text(params.starter_prompt).unwrap();
    let frame = format!(
        "{}{}{}",
        params.starter_prompt.system_prefix().unwrap(),
        expected,
        codeterm_wire::domios::DOMIOS_CLOSE_TAG
    );
    let argument = codeterm_util::shell::ShellSyntax::quote_native_arg(&frame);
    for command in [
        native.build_launch_command(&params),
        js.build_launch_command(&params),
    ] {
        assert!(command.ends_with(&format!(" -- {argument}")));
    }
}

#[test]
fn general_bootstrap_starter_matches_native_and_js() {
    if require_plugins().is_none() {
        return;
    }
    let (native, js) = pair();
    let prompt = crate::provider::StarterPrompt::GeneralBootstrap;
    assert_eq!(
        native.starter_prompt_text(prompt),
        js.starter_prompt_text(prompt)
    );
    let params = AgentLaunchParams {
        task: Some("fragment-k83".into()),
        starter_prompt: prompt,
        ..Default::default()
    };
    let frame = crate::provider::StarterPrompt::system_prefix(prompt).unwrap();
    let argument = codeterm_util::shell::ShellSyntax::quote_native_arg(&format!(
        "{frame}{}{close}",
        prompt.host_text().unwrap(),
        close = codeterm_wire::domios::DOMIOS_CLOSE_TAG
    ));
    for command in [
        native.build_launch_command(&params),
        js.build_launch_command(&params),
    ] {
        assert!(command.ends_with(&format!(" -- {argument}")));
    }
}
