use super::*;

fn board() -> CanvasBoardDocument {
    serde_json::from_value(json!({
        "format":"domios.canvas/2", "revision":4,
        "regions":[{"id":"r", "name":"R", "owner_tab_id":"alice", "owner_label":"Alice", "x":0, "y":0, "w":500, "h":400}],
        "items":[{"id":"a", "kind":"note", "markdown":"a", "author":{"tab_id":"alice","label":"Alice"}, "region":"r", "x":10, "y":10, "w":100, "h":100}], "views":[]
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

#[test]
fn effective_geometry_matches_shared_renderer_fixture() {
    let fixture: Value = serde_json::from_str(include_str!("geometry_fixture.json")).unwrap();
    let board: CanvasBoardDocument = serde_json::from_value(fixture["board"].clone()).unwrap();
    let actual: Vec<Value> = board
        .items
        .iter().enumerate()
        .zip(resolved_items(&board))
        .map(|((index, item), f)| json!({"id": item_id_at(item, index), "x":f.x, "y":f.y, "w":f.w, "h":f.h}))
        .collect();
    assert_eq!(json!(actual), fixture["expected"]);
}

#[test]
fn owner_region_translation_is_atomic_and_preserves_implicit_sizes_and_attribution() {
    let mut current = board();
    current.items[0].as_object_mut().unwrap().remove("w");
    current.items[0].as_object_mut().unwrap().remove("h");
    current.items[0]["baseline"] = json!(24);
    let request: LayoutRequest = serde_json::from_value(json!({"frame":{"x":0,"y":0,"w":2000,"h":2000},"sources":[
        {"label":"h","line":1,"text":"H:|-100-[r(500)]"}, {"label":"v","line":1,"text":"V:|-100-[r]"}
    ]})).unwrap();
    let (next, ops) = calculate(&current, &CanvasCaller::Owner, false, &request).unwrap();
    assert_eq!(next.revision, current.revision + 1);
    assert_eq!(next.items[0]["x"], json!(110.0));
    assert_eq!(next.items[0]["y"], json!(110.0));
    assert!(next.items[0].get("w").is_none());
    assert!(next.items[0].get("h").is_none());
    assert_eq!(next.items[0]["author"], current.items[0]["author"]);
    assert_eq!(next.items[0]["baseline"], current.items[0]["baseline"]);
    assert!(ops
        .iter()
        .any(|op| op == &json!({"op":"move_item","id":"a","x":110.0,"y":110.0})));
    assert!(ops.iter().any(|op| op["op"] == "move_region"));
    assert_eq!(current.items[0]["x"], json!(10));
    let mut outside = current.clone();
    outside.items[0]["x"] = json!(400);
    assert!(calculate(&outside, &CanvasCaller::Owner, false, &request).is_err());
    assert_eq!(outside.revision, current.revision);
    let mut shrink = request.clone();
    shrink.sources.as_mut().unwrap()[0].text = "H:|-100-[r(250)]".into();
    assert!(calculate(&current, &CanvasCaller::Owner, false, &shrink).is_err());
    let mut no_op = request.clone();
    no_op.sources.as_mut().unwrap()[0].text = "H:|-0-[r(500)]".into();
    no_op.sources.as_mut().unwrap()[1].text = "V:|-0-[r]".into();
    assert!(calculate(&outside, &CanvasCaller::Owner, false, &no_op).is_ok());
}

#[test]
fn manager_checks_foreign_author_even_in_own_region_and_refuses_unknown_or_outside() {
    let mut current = board();
    current.regions[0].owner_tab_id = Some("manager".into());
    let mut next = current.clone();
    next.regions[0].x = 20.0;
    assert!(validate_foreign_containment(&current, &next, "manager").is_err());
    next.regions[0].x = 5.0;
    assert!(validate_foreign_containment(&current, &next, "manager").is_ok());
    current.items[0].as_object_mut().unwrap().remove("author");
    assert!(validate_foreign_containment(&current, &next, "manager").is_err());
    current.items[0]["author"] = json!({"tab_id":"alice","label":"Alice"});
    current.items[0]["x"] = json!(600);
    assert!(validate_foreign_containment(&current, &next, "manager").is_err());
    current.items[0]["author"] = json!({"tab_id":"manager","label":"Manager"});
    assert!(validate_foreign_containment(&current, &next, "manager").is_err());
    assert!(validate_foreign_containment(&current, &current, "manager").is_ok());
    let mut intrusion = board();
    let mut other = intrusion.regions[0].clone();
    other.id = "other".into();
    other.x = 600.0;
    other.w = 100.0;
    intrusion.regions.push(other);
    let mut moved = intrusion.clone();
    moved.regions[1].x = 105.0;
    assert!(validate_foreign_containment(&intrusion, &moved, "manager").is_err());
    moved.regions[1].x = 110.0;
    assert!(validate_foreign_containment(&intrusion, &moved, "manager").is_ok());
}

#[test]
fn baseline_defaults_survive_storage_and_resize_is_atomic() {
    let empty = CanvasBoardDocument::empty(None);
    let add: CanvasBoardOp = serde_json::from_value(
        json!({"op":"add_item", "item":{"id":"a","kind":"note","markdown":"text","baseline":24}}),
    )
    .unwrap();
    let added = super::super::apply_ops_to_document(&empty, &CanvasCaller::Owner, &[add]).unwrap();
    assert!(added.items[0].get("h").is_none());
    assert_eq!(
        storage::parse_board_v2(&storage::serialize_board_v2(&added).unwrap()).unwrap(),
        added
    );
    let update: CanvasBoardOp =
        serde_json::from_value(json!({"op":"update_item","id":"a","baseline":180})).unwrap();
    let updated =
        super::super::apply_ops_to_document(&added, &CanvasCaller::Owner, &[update]).unwrap();
    let invalid: CanvasBoardOp =
        serde_json::from_value(json!({"op":"move_item","id":"a","h":100})).unwrap();
    assert!(
        super::super::apply_ops_to_document(&updated, &CanvasCaller::Owner, &[invalid]).is_err()
    );
    assert_eq!(updated.items[0]["baseline"], json!(180.0));
    let clear: CanvasBoardOp =
        serde_json::from_value(json!({"op":"move_item","id":"a","h":100,"baseline":null})).unwrap();
    let cleared =
        super::super::apply_ops_to_document(&updated, &CanvasCaller::Owner, &[clear]).unwrap();
    assert!(cleared.items[0].get("baseline").is_none());
    assert_eq!(cleared.items[0]["h"], json!(100.0));
    let mut invalid_default = added.clone();
    invalid_default.items[0]["baseline"] = json!(181);
    assert!(storage::serialize_board_v2(&invalid_default).is_err());
    let mut tall = added.clone();
    tall.items[0]["h"] = json!(240);
    tall.items[0]["baseline"] = json!(200);
    let reset_height: CanvasBoardOp =
        serde_json::from_value(json!({"op":"move_item","id":"a","h":null})).unwrap();
    assert!(
        super::super::apply_ops_to_document(&tall, &CanvasCaller::Owner, &[reset_height]).is_err()
    );
    let reset_and_clear: CanvasBoardOp =
        serde_json::from_value(json!({"op":"move_item","id":"a","h":null,"baseline":null}))
            .unwrap();
    let reset =
        super::super::apply_ops_to_document(&tall, &CanvasCaller::Owner, &[reset_and_clear])
            .unwrap();
    assert!(reset.items[0].get("h").is_none());
    assert!(reset.items[0].get("baseline").is_none());
}

#[test]
fn layout_accepts_implicit_dimensions_flow_and_view_generated_ids() {
    let mut current = board();
    let item = current.items[0].as_object_mut().unwrap();
    for key in ["id", "x", "y", "w", "h"] {
        item.remove(key);
    }
    let req: LayoutRequest = serde_json::from_value(json!({"region_id":"r","sources":[
        {"label":"h","line":1,"text":"H:|-24-[item-1(320)]"}, {"label":"v","line":1,"text":"V:|-24-[item-1]"}
    ]})).unwrap();
    let owner = CanvasCaller::Owner;
    let (next, preview) = calculate(&current, &owner, false, &req).unwrap();
    assert_eq!(next.items[0]["x"], json!(24.0));
    assert!(next.items[0].get("h").is_none());
    assert!(next.items[0].get("w").is_none());
    assert!(next.items[0].get("id").is_none());
    assert_eq!(preview[0]["id"], json!("item-1"));
    assert_eq!(current.items[0].get("x"), None);
}
