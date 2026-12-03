use super::element_clip;
use serde_json::{json, Value};

fn model(border: [f64; 8]) -> Value {
    json!({"model": {"border": border}})
}

fn metrics(scroll_x: f64, scroll_y: f64, dpr: f64) -> Value {
    json!({"cssLayoutViewport": {"pageX": scroll_x, "pageY": scroll_y}, "devicePixelRatio": dpr})
}

#[test]
fn clip_adds_scroll_and_covers_fractional_edges() {
    let quad = model([10.5, 20.25, 110.5, 20.25, 110.5, 70.75, 10.5, 70.75]);
    assert_eq!(
        element_clip(&quad, &metrics(5.0, 1000.0, 1.0), 1.0).unwrap(),
        [15.0, 1020.0, 101.0, 51.0]
    );
}

#[test]
fn device_scale_keeps_css_clip_but_counts_toward_the_pixel_limit() {
    let quad = model([0.0, 0.0, 2000.0, 0.0, 2000.0, 1500.0, 0.0, 1500.0]);
    for dpr in [1.0, 2.0] {
        assert_eq!(
            element_clip(&quad, &metrics(0.0, 0.0, dpr), 1.0).unwrap(),
            [0.0, 0.0, 2000.0, 1500.0]
        );
    }
    assert!(element_clip(&quad, &metrics(0.0, 0.0, 3.0), 1.0).is_err());
    assert!(element_clip(&quad, &metrics(0.0, 0.0, 3.0), 0.5).is_ok());
}

#[test]
fn clip_crops_at_the_page_origin_and_refuses_empty_or_offpage_boxes() {
    let partly = model([-30.0, 0.0, 70.0, 0.0, 70.0, 10.0, -30.0, 10.0]);
    assert_eq!(
        element_clip(&partly, &metrics(0.0, 0.0, 1.0), 1.0).unwrap(),
        [0.0, 0.0, 70.0, 10.0]
    );
    for quad in [
        model([5.0, 5.0, 5.0, 5.0, 5.0, 9.0, 5.0, 9.0]),
        model([-90.0, 0.0, -10.0, 0.0, -10.0, 10.0, -90.0, 10.0]),
        json!({}),
    ] {
        assert!(element_clip(&quad, &metrics(0.0, 0.0, 1.0), 1.0).is_err());
    }
}
