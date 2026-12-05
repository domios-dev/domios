use super::*;

fn board() -> CanvasBoardDocument {
    serde_json::from_value(json!({
        "format":"domios.canvas/2", "revision":4,
        "regions":[{"id":"r", "name":"R", "owner_tab_id":"alice", "owner_label":"Alice", "x":0, "y":0, "w":500, "h":400}],
        "items":[{"id":"a", "kind":"note", "markdown":"a", "region":"r", "x":10, "y":10, "w":100, "h":100}], "views":[]
    })).unwrap()
}
fn request() -> LayoutRequest {
    serde_json::from_value(json!({"expected_revision":4,"region_id":"r", "sources":[
        {"label":"--line 1","line":1,"text":"H:|-24-[a(100)]"},
        {"label":"--line 2","line":1,"text":"V:|-24-[a]"}
    ]}))
    .unwrap()
}

#[test]
fn layout_conversion_authority_and_reapply_are_atomic() {
    let original = board();
    let alice = CanvasCaller::Tab {
        tab_id: "alice".into(),
        label: "Alice".into(),
    };
    let bob = CanvasCaller::Tab {
        tab_id: "bob".into(),
        label: "Bob".into(),
    };
    assert!(calculate(&original, &bob, false, &request()).is_err());
    let (applied, ops) = calculate(&original, &alice, false, &request()).unwrap();
    assert_eq!(original.revision, 4);
    assert_eq!(applied.revision, 5);
    assert_eq!(ops.len(), 1);
    assert_eq!(applied.items[0]["x"], json!(24.0));
    assert_eq!(applied.items[0]["y"], json!(24.0));
    assert_eq!(
        storage::parse_board_v2(&storage::serialize_board_v2(&applied).unwrap()).unwrap(),
        applied
    );
    let drag: CanvasBoardOp =
        serde_json::from_value(json!({"op":"move_item", "id":"a", "x":30})).unwrap();
    let dragged =
        super::super::apply_ops_to_document(&applied, &CanvasCaller::Owner, &[drag]).unwrap();
    assert!(dragged.regions[0].layout.as_ref().unwrap().overridden);
    let mut again: LayoutRequest =
        serde_json::from_value(json!({"region_id":"r", "reapply":true})).unwrap();
    assert!(calculate(&dragged, &alice, false, &again).is_err());
    again.force = true;
    assert!(
        !calculate(&dragged, &alice, false, &again)
            .unwrap()
            .0
            .regions[0]
            .layout
            .as_ref()
            .unwrap()
            .overridden
    );
}

#[test]
fn foreign_frame_move_cannot_change_item_containment() {
    let original = board();
    let mut moved = original.clone();
    moved.regions[0].x = 50.0;
    assert!(validate_foreign_containment(&original, &moved, "manager").is_err());
    moved.regions[0].x = 5.0;
    assert!(validate_foreign_containment(&original, &moved, "manager").is_ok());
    assert_eq!(original.items, moved.items);
}

#[test]
fn collision_and_revision_conflicts_refuse_changes() {
    let current = board();
    assert!(matches!(
        revision(&current, 3),
        Err(CanvasBoardError::RevisionConflict {
            current_revision: 4,
            ..
        })
    ));
    let mut next = current.clone();
    let mut region = next.regions[0].clone();
    region.id = "another".into();
    next.regions.push(region);
    assert!(no_new_collisions(&current, &next).is_err());
    assert_eq!(current.regions.len(), 1);
}
