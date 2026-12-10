use super::*;
use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};

fn json_response(body: &'static str) -> Response {
    (
        [(axum::http::header::CONTENT_TYPE, "application/json")],
        body,
    )
        .into_response()
}

async fn body_frames(body: &mut CarrierStream) -> Vec<Value> {
    assert_eq!(frame(body).await["status"], 200);
    let mut frames = Vec::new();
    loop {
        let frame = frame(body).await;
        if let Some(end) = frame.get("end") {
            assert_eq!(end["reason"], "eof");
            return frames;
        }
        frames.push(frame);
    }
}

#[tokio::test]
async fn a_json_body_within_one_chunk_is_one_parsed_frame_and_others_stay_chunked() {
    let large = serde_json::json!({ "text": "x".repeat(9 * 1024) });
    for carrier in CARRIERS {
        let (_fixture, state) = fixture();
        let router = app(
            Router::new()
                .route(
                    "/api/small-json",
                    get(|| async { Json(serde_json::json!({"ok":true,"text":"雪\nline"})) }),
                )
                .route(
                    "/api/large-json",
                    get({
                        let large = large.clone();
                        move || async move { Json(large) }
                    }),
                )
                .route(
                    "/api/pretty-json",
                    get(|| async { json_response("{\n  \"pretty\": true\n}") }),
                )
                .route(
                    "/api/invalid-json",
                    get(|| async { json_response("not json") }),
                ),
            state,
        );
        let (session, mut body) = open_carrier(carrier, &router).await;
        let read = |id: &'static str, path: &'static str| {
            router
                .clone()
                .oneshot(request(&session, id, "GET", path, Body::empty()))
        };

        assert_eq!(
            read("small", "/api/small-json").await.unwrap().status(),
            StatusCode::ACCEPTED
        );
        let frames = body_frames(&mut body).await;
        assert_eq!(frames.len(), 1, "{carrier:?}");
        assert_eq!(
            frames[0]["json"],
            serde_json::json!({"ok":true,"text":"雪\nline"})
        );
        assert!(frames[0].get("chunk").is_none(), "{carrier:?}");

        for (id, path, expected) in [
            ("large", "/api/large-json", large.to_string()),
            (
                "pretty",
                "/api/pretty-json",
                "{\n  \"pretty\": true\n}".to_owned(),
            ),
            ("invalid", "/api/invalid-json", "not json".to_owned()),
        ] {
            assert_eq!(read(id, path).await.unwrap().status(), StatusCode::ACCEPTED);
            let frames = body_frames(&mut body).await;
            assert!(
                frames.iter().all(|frame| frame["enc"] == "utf8"),
                "{carrier:?} {path}"
            );
            let text: String = frames
                .iter()
                .map(|frame| frame["chunk"].as_str().unwrap())
                .collect();
            assert_eq!(text, expected, "{carrier:?} {path}");
        }
    }
}
