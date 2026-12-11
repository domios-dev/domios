use super::*;

fn entry(key: &str, x: f64, visible: bool) -> SurfaceSyncEntry {
    SurfaceSyncEntry {
        key: key.to_owned(),
        bounds: SurfaceBounds {
            x,
            y: 10.0,
            width: 800.0,
            height: 600.0,
        },
        visible,
    }
}

#[test]
fn reserve_gives_each_mount_a_fresh_label_and_refuses_a_second_webview_per_key() {
    let mut registry = SurfaceRegistry::default();
    let first = registry
        .reserve("self:notes", "notes")
        .expect("first mount");
    assert!(first.label.starts_with(SURFACE_LABEL_PREFIX));
    assert_eq!(registry.reserve("self:notes", "notes"), None);
    assert_eq!(
        registry
            .by_label(&first.label)
            .map(|record| record.key.as_str()),
        Some("self:notes")
    );

    assert_eq!(registry.remove("self:notes"), Some(first.clone()));
    let recreated = registry.reserve("self:notes", "notes").expect("recreate");
    assert_ne!(recreated.label, first.label);
    assert_eq!(registry.by_label(&first.label), None);
    assert_eq!(
        registry
            .by_label(&recreated.label)
            .map(|record| record.app_id.as_str()),
        Some("notes")
    );
    assert_eq!(registry.surface_count(), 1);
}

#[test]
fn clearing_for_a_new_host_document_drops_every_surface_and_never_reuses_a_label() {
    let mut registry = SurfaceRegistry::default();
    let notes = registry.reserve("self:notes", "notes").expect("notes");
    let board = registry.reserve("self:board", "board").expect("board");
    let mut cleared: Vec<String> = registry
        .clear()
        .into_iter()
        .map(|record| record.label)
        .collect();
    cleared.sort();
    let mut expected = vec![notes.label.clone(), board.label.clone()];
    expected.sort();
    assert_eq!(cleared, expected);
    assert_eq!(registry.surface_count(), 0);
    let again = registry.reserve("self:notes", "notes").expect("remount");
    assert!(again.label != notes.label && again.label != board.label);

    let mut pending = PendingSync::default();
    assert!(pending.merge(vec![entry("self:notes", 1.0, true)]));
    pending.clear();
    assert!(pending.take().is_empty());
}

#[test]
fn surface_keys_are_bounded_and_free_of_control_characters() {
    assert!(validate_surface_key("peer-1:app_a").is_ok());
    assert!(validate_surface_key("").is_err());
    assert!(validate_surface_key("self:a\nb").is_err());
    assert!(validate_surface_key(&"k".repeat(301)).is_err());
}

#[test]
fn bounds_round_to_whole_physical_pixels_and_reject_empty_or_non_finite_input() {
    let bounds = SurfaceBounds {
        x: 200.4,
        y: -3.6,
        width: 799.5,
        height: 600.0,
    };
    assert_eq!(
        bounds.to_physical(),
        Some(PhysicalPlacement {
            x: 200,
            y: -4,
            width: 800,
            height: 600
        })
    );
    assert_eq!(
        SurfaceBounds {
            width: 0.0,
            ..bounds
        }
        .to_physical(),
        None
    );
    assert_eq!(
        SurfaceBounds {
            x: f64::NAN,
            ..bounds
        }
        .to_physical(),
        None
    );
}

#[test]
fn pending_sync_keeps_only_the_newest_placement_per_surface_and_schedules_once() {
    let mut pending = PendingSync::default();
    assert!(pending.merge(vec![entry("a", 1.0, true), entry("b", 2.0, true)]));
    assert!(
        !pending.merge(vec![entry("a", 5.0, false)]),
        "a pass is already scheduled"
    );
    assert_eq!(
        pending.take(),
        vec![entry("a", 5.0, false), entry("b", 2.0, true)]
    );
    assert!(pending.take().is_empty());

    assert!(!pending.merge(Vec::new()), "nothing to apply");
    assert!(pending.merge(vec![entry("c", 1.0, true)]));
    pending.forget("c");
    assert!(pending.take().is_empty());
}

#[test]
fn embed_page_sits_next_to_the_host_page() {
    let bundled = url::Url::parse("http://127.0.0.1:7686/bundled/index.html?x=1#y").unwrap();
    assert_eq!(
        embed_page_url(&bundled).unwrap().as_str(),
        "http://127.0.0.1:7686/bundled/app-embed.html"
    );
    let dev = url::Url::parse("http://localhost:1420/").unwrap();
    assert_eq!(
        embed_page_url(&dev).unwrap().as_str(),
        "http://localhost:1420/app-embed.html"
    );
}

#[test]
fn gtk_placement_follows_the_host_widget_not_the_display_scale() {
    let viewport = Some(HostViewport {
        width: 2940.0,
        height: 1856.0,
    });
    // A page zoom of 1.25 on a 1x display: 2940 device px of viewport fill 2352 logical px.
    assert!((logical_per_device_pixel(2352, viewport, 1) - 0.8).abs() < 1e-9);
    assert!((logical_per_device_pixel(1470, viewport, 2) - 0.5).abs() < 1e-9);
    // Before the host widget is allocated or without a viewport, the display scale stands in.
    assert!((logical_per_device_pixel(0, viewport, 2) - 0.5).abs() < 1e-9);
    assert!((logical_per_device_pixel(2352, None, 1) - 1.0).abs() < 1e-9);
}

#[test]
fn gtk_insets_give_the_slot_its_exact_size_and_cut_it_at_the_window_edge() {
    // Inside the window: the slot gets exactly its length, however large WebKit's natural size is.
    assert_eq!(edge_insets(765, 435, 1200), (765, 0));
    assert_eq!(edge_insets(66, 215, 800), (66, 519));
    // Past the right edge or above the top: only the visible part remains.
    assert_eq!(edge_insets(1000, 458, 1200), (1000, 0));
    assert_eq!(edge_insets(-40, 300, 800), (0, 540));
    // Wholly outside: one pixel, never a negative size.
    assert_eq!(edge_insets(1500, 200, 1200), (1199, 0));
}

#[test]
fn gtk_app_webviews_map_only_inside_a_committed_slot_of_a_laid_out_overlay() {
    let laid_out = (1200, 800);
    // No slot yet, or an overlay not allocated yet: mapping would cover the whole window.
    assert_eq!(
        gtk_mapping(false, laid_out, true, false),
        GtkMapping::Unmapped
    );
    assert_eq!(
        gtk_mapping(false, laid_out, false, true),
        GtkMapping::Unmapped
    );
    assert_eq!(gtk_mapping(true, (1, 1), true, false), GtkMapping::Unmapped);
    assert_eq!(gtk_mapping(true, (0, 0), false, true), GtkMapping::Unmapped);
    // With a slot: shown when visible, transparent only for a still, otherwise unmapped.
    assert_eq!(gtk_mapping(true, laid_out, true, false), GtkMapping::Shown);
    assert_eq!(gtk_mapping(true, laid_out, true, true), GtkMapping::Shown);
    assert_eq!(
        gtk_mapping(true, laid_out, false, true),
        GtkMapping::Transparent
    );
    assert_eq!(
        gtk_mapping(true, laid_out, false, false),
        GtkMapping::Unmapped
    );
}

fn placement(key: &str, visible: bool) -> SurfaceSyncEntry {
    SurfaceSyncEntry {
        key: key.to_owned(),
        bounds: SurfaceBounds {
            x: 10.0,
            y: 20.0,
            width: 300.0,
            height: 200.0,
        },
        visible,
    }
}

#[test]
fn no_surface_shows_before_the_host_is_interactive() {
    let mut gate = RevealGate::default();
    let applied = gate.pass(vec![placement("a", true), placement("b", false)]);
    assert!(applied.iter().all(|entry| !entry.visible));
    assert_eq!(applied[0].bounds, placement("a", true).bounds);
    // The newest placement wins; one hidden again before the reveal is not shown by it.
    gate.pass(vec![placement("b", true)]);
    gate.pass(vec![placement("a", false)]);
    gate.forget("c");
    assert_eq!(gate.open(), vec![placement("b", true)]);
    // Open: placements pass unchanged until a new host document closes it again.
    assert_eq!(
        gate.pass(vec![placement("a", true)]),
        vec![placement("a", true)]
    );
    gate.close();
    assert!(!gate.pass(vec![placement("a", true)])[0].visible);
}

#[test]
fn pending_sync_schedules_again_after_a_clear_or_a_failed_schedule() {
    let mut pending = PendingSync::default();
    assert!(pending.merge(vec![entry("a", 1.0, true)]));
    pending.clear();
    assert!(
        pending.merge(vec![entry("a", 2.0, true)]),
        "a cleared queue schedules its next pass"
    );
    pending.unschedule();
    assert!(
        pending.merge(vec![entry("b", 3.0, true)]),
        "a pass that was never scheduled is scheduled by the next merge"
    );
    assert_eq!(
        pending.take(),
        vec![entry("a", 2.0, true), entry("b", 3.0, true)]
    );
}
