use super::*;
use std::collections::BTreeMap;

fn element(x: f64, y: f64, w: f64, h: f64) -> LayoutElement {
    LayoutElement {
        frame: LayoutFrame { x, y, w, h },
        baseline: None,
    }
}

fn input(lines: &[&str], elements: &[(&str, LayoutElement)]) -> LayoutInput {
    LayoutInput {
        sources: lines
            .iter()
            .enumerate()
            .map(|(index, text)| LayoutSource {
                label: "test".into(),
                line: index + 1,
                text: (*text).into(),
            })
            .collect(),
        scope: LayoutScope::Region,
        frame: Some(LayoutFrame {
            x: 0.0,
            y: 0.0,
            w: 608.0,
            h: 500.0,
        }),
        default_gap: 24.0,
        distribute_equal: false,
        fixed_ids: Default::default(),
        creation_id: None,
        elements: elements
            .iter()
            .map(|(id, element)| ((*id).to_owned(), element.clone()))
            .collect::<BTreeMap<_, _>>(),
    }
}

#[test]
fn resolves_rows_equal_widths_and_columns_without_moving_unnamed_items() {
    let input = input(
        &["H:|-24-[a(160)]-16-[b(==a)]", "V:|-24-[a]", "V:|-24-[b]"],
        &[
            ("a", element(0.0, 0.0, 160.0, 80.0)),
            ("b", element(0.0, 0.0, 100.0, 80.0)),
            ("untouched", element(0.0, 0.0, 10.0, 10.0)),
        ],
    );
    let output = solve(&input).unwrap();
    assert_eq!(output.frames.len(), 2);
    assert_eq!(
        output.frames["a"],
        LayoutFrame {
            x: 24.0,
            y: 24.0,
            w: 160.0,
            h: 80.0
        }
    );
    assert_eq!(
        output.frames["b"],
        LayoutFrame {
            x: 200.0,
            y: 24.0,
            w: 160.0,
            h: 80.0
        }
    );
}

#[test]
fn grid_uses_equal_columns_and_stable_row_heights() {
    let items = ["a", "b", "c", "d", "e", "f"].map(|id| (id, element(0.0, 0.0, 80.0, 80.0)));
    let input = input(&["grid(cols=3 gap=16 [a][b][c][d][e][f])"], &items);
    let output = solve(&input).unwrap();
    assert_eq!(
        output.frames["a"],
        LayoutFrame {
            x: 24.0,
            y: 24.0,
            w: 176.0,
            h: 80.0
        }
    );
    assert_eq!(
        output.frames["f"],
        LayoutFrame {
            x: 408.0,
            y: 120.0,
            w: 176.0,
            h: 80.0
        }
    );
    assert_eq!(solve(&input).unwrap().frames, output.frames);
}

#[test]
fn bounds_priorities_conflicts_and_ambiguity_are_explicit() {
    let one = [("a", element(0.0, 0.0, 100.0, 80.0))];
    let preferred = input(&["H:|-[a(>=100,<=200,160@900,120@800)]", "V:|-[a]"], &one);
    assert_eq!(solve(&preferred).unwrap().frames["a"].w, 160.0);
    let conflict = input(&["H:|-[a(100)]", "H:|-[a(200)]", "V:|-[a]"], &one);
    let error = solve(&conflict).unwrap_err();
    assert!(matches!(error.code, LayoutErrorCode::Unsatisfiable));
    assert!(error.positions.iter().any(|position| position.line == 1));
    assert!(error.positions.iter().any(|position| position.line == 2));
    let ambiguous = input(&["H:|-[a(100)]"], &one);
    assert!(matches!(
        solve(&ambiguous).unwrap_err().code,
        LayoutErrorCode::Ambiguous
    ));
}

#[test]
fn baseline_requires_explicit_metric() {
    let mut a = element(0.0, 0.0, 100.0, 80.0);
    let mut b = element(0.0, 0.0, 100.0, 80.0);
    a.baseline = Some(20.0);
    b.baseline = Some(30.0);
    let mut input = input(
        &["H:|-[a]-[b] align:baseline", "V:|-40-[a]"],
        &[("a", a), ("b", b)],
    );
    assert_eq!(solve(&input).unwrap().frames["b"].y, 30.0);
    input.elements.get_mut("b").unwrap().baseline = None;
    assert!(matches!(
        solve(&input).unwrap_err().code,
        LayoutErrorCode::UnsupportedBaseline
    ));
}

#[test]
fn board_frame_can_arrange_a_stacked_team_in_one_row() {
    let mut input = input(
        &[
            "H:|-[design]-80-[media]-80-[notes]-|",
            "V:|-[design]",
            "V:|-[media]",
            "V:|-[notes]",
        ],
        &[
            ("design", element(0.0, 0.0, 960.0, 640.0)),
            ("media", element(0.0, 720.0, 960.0, 640.0)),
            ("notes", element(0.0, 1440.0, 960.0, 640.0)),
        ],
    );
    input.scope = LayoutScope::Board;
    input.default_gap = 80.0;
    input.frame = Some(LayoutFrame {
        x: 0.0,
        y: 0.0,
        w: 3200.0,
        h: 800.0,
    });
    let output = solve(&input).unwrap();
    assert_eq!(
        (
            output.frames["design"].x,
            output.frames["media"].x,
            output.frames["notes"].x
        ),
        (80.0, 1120.0, 2160.0)
    );
    assert_eq!(output.frames["notes"].y, 80.0);
}

#[test]
fn creation_anchors_existing_regions_and_defaults_cross_axis() {
    let mut input = input(
        &["H:[design]-80-[media]"],
        &[
            ("design", element(10.0, 20.0, 960.0, 640.0)),
            ("media", element(0.0, 0.0, 960.0, 640.0)),
        ],
    );
    input.scope = LayoutScope::Board;
    input.frame = None;
    input.fixed_ids.insert("design".into());
    input.creation_id = Some("media".into());
    let output = solve(&input).unwrap();
    assert_eq!(output.frames["design"].x, 10.0);
    assert_eq!(
        output.frames["media"],
        LayoutFrame {
            x: 1050.0,
            y: 20.0,
            w: 960.0,
            h: 640.0
        }
    );
}
