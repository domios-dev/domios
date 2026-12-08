use serde_json::json;

use super::parse_origin_port;

#[test]
fn origin_port_accepts_null_zero_and_ports_but_not_the_api_port_or_garbage() {
    assert_eq!(parse_origin_port(None, 7685), Ok(None));
    assert_eq!(parse_origin_port(Some(&json!(null)), 7685), Ok(None));
    assert_eq!(parse_origin_port(Some(&json!(0)), 7685), Ok(Some(0)));
    assert_eq!(
        parse_origin_port(Some(&json!(23000)), 7685),
        Ok(Some(23000))
    );
    for bad in [
        json!(7685),
        json!(70000),
        json!(-1),
        json!(1.5),
        json!("17685"),
        json!(true),
    ] {
        assert!(parse_origin_port(Some(&bad), 7685).is_err(), "{bad}");
    }
}
