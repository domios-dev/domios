use super::*;

#[test]
fn crashed_frames_report_each_app_origin_once() {
    let origins = crashed_frame_origins([
        "http://app-a.localhost:17685/apps/app_a/index.html",
        "http://app-a.localhost:17685/apps/app_a/inner.html?x=1",
        "http://mesh-0123456789abcdef.localhost:17685/mesh-apps/p/a/",
        "about:srcdoc",
        "not a url",
    ]);
    assert_eq!(
        origins,
        vec![
            "http://app-a.localhost:17685".to_string(),
            "http://mesh-0123456789abcdef.localhost:17685".to_string(),
        ]
    );
}
