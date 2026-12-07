use super::*;

fn two_workspaces() -> (MultiplexerState, String, String) {
    let mut mux = MultiplexerState::empty();
    let first = mux.create_workspace("first".into(), None).id;
    let second = mux.create_workspace("second".into(), None).id;
    (mux, first, second)
}

fn title(mux: &MultiplexerState, tab_id: &str) -> String {
    mux.get_tab(tab_id).unwrap().title.clone()
}

#[test]
fn generated_names_never_repeat_across_workspaces() {
    let (mut mux, first, second) = two_workspaces();
    let tabs: Vec<String> = (0..60)
        .map(|index| {
            let workspace = if index % 2 == 0 { &first } else { &second };
            mux.create_tab(workspace).unwrap()
        })
        .collect();
    let keys: HashSet<String> = tabs
        .iter()
        .map(|tab| names::title_key(&title(&mux, tab)))
        .collect();
    assert_eq!(keys.len(), tabs.len());
}

#[test]
fn a_custom_title_taken_in_another_workspace_gets_a_numeric_suffix_on_rename() {
    let (mut mux, first, second) = two_workspaces();
    let holder = mux.create_tab(&first).unwrap();
    let renamed = mux.create_tab(&second).unwrap();
    let third = mux.create_tab(&second).unwrap();
    mux.rename_tab(&holder, "Mixer").unwrap();

    mux.rename_tab(&renamed, " mixer ").unwrap();
    mux.rename_tab(&third, "MIXER").unwrap();

    assert_eq!(title(&mux, &holder), "Mixer");
    assert_eq!(title(&mux, &renamed), "mixer 2");
    assert_eq!(title(&mux, &third), "MIXER 3");
    mux.rename_tab(&holder, "Mixer").unwrap();
    assert_eq!(
        title(&mux, &holder),
        "Mixer",
        "a tab never collides with itself"
    );
}

#[test]
fn a_taken_pool_name_is_replaced_by_another_free_pool_name() {
    let (mut mux, first, second) = two_workspaces();
    let holder = mux.create_tab(&first).unwrap();
    let spawned = mux.create_tab(&second).unwrap();
    mux.rename_tab(&holder, "Euler").unwrap();

    mux.rename_tab_at_level(&spawned, "euler", TitleLevel::Agent)
        .unwrap();

    let chosen = title(&mux, &spawned);
    assert_ne!(names::title_key(&chosen), "euler");
    assert!(!chosen.contains(' '), "{chosen}");
    assert_eq!(title(&mux, &holder), "Euler");
}

#[test]
fn an_explicit_title_re_rolls_an_auto_generated_holder_instead_of_yielding() {
    let (mut mux, first, second) = two_workspaces();
    let placeholder = mux.create_tab(&first).unwrap();
    let generated = title(&mux, &placeholder);
    let named = mux.create_tab(&second).unwrap();

    mux.rename_tab(&named, &generated).unwrap();

    assert_eq!(title(&mux, &named), generated);
    let rerolled = mux.get_tab(&placeholder).unwrap();
    assert_ne!(
        names::title_key(&rerolled.title),
        names::title_key(&generated)
    );
    assert_eq!(rerolled.title_level, TitleLevel::Default);
}

#[test]
fn spawn_titles_yield_to_names_other_tabs_chose() {
    let (mut mux, first, second) = two_workspaces();
    let holder = mux.create_tab(&first).unwrap();
    let spawned = mux.create_tab(&second).unwrap();
    mux.rename_tab_at_level(&holder, "Scout", TitleLevel::Agent)
        .unwrap();

    mux.rename_tab(&spawned, "Scout").unwrap();

    assert_eq!(title(&mux, &holder), "Scout");
    assert_eq!(title(&mux, &spawned), "Scout 2");
}

#[test]
fn an_exhausted_pool_falls_back_to_a_numeric_suffix() {
    let mut occupied = HashSet::new();
    loop {
        let name = names::unique_pool_name(&occupied);
        if name.starts_with("Tab") {
            break;
        }
        occupied.insert(names::title_key(&name));
    }
    assert_eq!(names::distinct_title("Euler", &occupied), "Euler 2");
    assert_eq!(names::distinct_title("Fresh", &occupied), "Fresh");
}
