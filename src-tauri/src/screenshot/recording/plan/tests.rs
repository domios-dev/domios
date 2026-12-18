use super::*;

#[test]
fn selection_is_rounded_to_even_sides_inside_the_monitor() {
    let rect = capture_rect(1920, 1080, 10, 20, 301, 201).unwrap();
    assert_eq!(
        rect,
        Rect {
            x: 10,
            y: 20,
            width: 300,
            height: 200
        }
    );
}

#[test]
fn a_tiny_selection_at_the_edge_grows_back_onto_the_monitor() {
    let rect = capture_rect(1920, 1080, 1919, 1079, 1, 1).unwrap();
    assert_eq!(
        rect,
        Rect {
            x: 1856,
            y: 1016,
            width: 64,
            height: 64
        }
    );
}

#[test]
fn an_empty_selection_is_refused() {
    assert_eq!(capture_rect(1920, 1080, 0, 0, 0, 10), None);
}

#[test]
fn only_oversized_regions_are_scaled_down_in_proportion() {
    assert_eq!(output_size(1280, 720), (1280, 720));
    assert_eq!(output_size(3840, 2160), (2560, 1440));
    assert_eq!(output_size(5120, 1440), (2560, 720));
}

#[test]
fn the_stop_control_sits_below_then_above_then_inside_the_region() {
    let region = Rect {
        x: 100,
        y: 100,
        width: 400,
        height: 300,
    };
    let place = |region, excluded| control_origin(1920, 1080, region, 200, 40, excluded);
    assert_eq!(place(region, false), Some((200, 412)));
    let low = Rect {
        y: 700,
        height: 380,
        ..region
    };
    assert_eq!(place(low, false), Some((200, 648)));
    let tall = Rect {
        y: 0,
        height: 1080,
        ..region
    };
    assert_eq!(place(tall, false), Some((512, 1040)));
}

#[test]
fn a_full_monitor_recording_shows_the_control_only_where_capture_can_hide_it() {
    let full = Rect {
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
    };
    assert_eq!(
        control_origin(1920, 1080, full, 200, 40, true),
        Some((860, 968))
    );
    assert_eq!(control_origin(1920, 1080, full, 200, 40, false), None);
}
