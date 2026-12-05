use super::*;

#[test]
fn parses_relational_chains_and_source_positions() {
    let statement = parse("layout.txt", 3, "H:|-24-[hero]-16-[notes(==hero)]-24-|").unwrap();
    let Statement::Chain {
        axis,
        nodes,
        gaps,
        align,
    } = statement
    else {
        panic!("expected chain")
    };
    assert_eq!(axis, Axis::Horizontal);
    assert_eq!(nodes.len(), 4);
    assert_eq!(
        gaps.iter().map(|g| g.ticks).collect::<Vec<_>>(),
        vec![Some(24 * 1024), Some(16 * 1024), Some(24 * 1024)]
    );
    let Node::Item(notes) = &nodes[2] else {
        panic!("expected item")
    };
    assert_eq!(notes.id, "notes");
    assert_eq!(
        notes.predicates[0].dimension,
        Dimension::Item("hero".into())
    );
    assert_eq!(
        notes.position,
        Position {
            source: "layout.txt".into(),
            line: 3,
            column: 18
        }
    );
    assert!(align.is_none());
}

#[test]
fn parses_bounds_priorities_alignment_and_grid() {
    let Statement::Chain { nodes, align, .. } = parse(
        "line",
        1,
        "H:|-[a(>=320@900,<=640)]-[b(==a)] align:baseline",
    )
    .unwrap() else {
        panic!("expected chain")
    };
    let Node::Item(a) = &nodes[1] else {
        panic!("expected item")
    };
    assert_eq!(a.predicates[0].priority, 900);
    assert_eq!(a.predicates[0].relation, Relation::AtLeast);
    assert_eq!(a.predicates[1].relation, Relation::AtMost);
    assert_eq!(align.unwrap().0, Align::Baseline);
    let Statement::Grid {
        columns,
        gap_ticks,
        items,
        ..
    } = parse("line", 2, "grid(cols=3 gap=16 [a][b][c][d][e])").unwrap()
    else {
        panic!("expected grid")
    };
    assert_eq!((columns, gap_ticks, items.len()), (3, 16 * 1024, 5));
}

#[test]
fn rejects_unrepresentable_numbers_invalid_alignment_and_duplicate_grid_items() {
    for input in [
        "H:|-[a(0.1)]",
        "H:|-[a] align:leading",
        "grid(cols=2 gap=1 [a][a])",
        "H:|-[a(1@0)]",
    ] {
        let error = parse("input", 7, input).unwrap_err();
        assert_eq!(error.position.source, "input");
        assert_eq!(error.position.line, 7);
        assert!(error.position.column > 1);
    }
}

#[test]
fn parses_binary_exact_fraction_deterministically() {
    let input = "V:|-0.125-[caption(160)]";
    let first = parse("line", 1, input).unwrap();
    assert_eq!(first, parse("line", 1, input).unwrap());
    let Statement::Chain { gaps, .. } = first else {
        panic!("expected chain")
    };
    assert_eq!(gaps[0].ticks, Some(128));
}

#[test]
fn parses_priority_on_gap_before_closing_dash() {
    let Statement::Chain { gaps, .. } = parse("line", 1, "H:[a]-16@750-[b]").unwrap() else {
        panic!("expected chain")
    };
    assert_eq!(gaps[0].ticks, Some(16 * 1024));
    assert_eq!(gaps[0].priority, 750);
}
