use serde_json::json;

use super::{check_api_port_against_origin_port, parse_origin_port};

const API_PORTS: [u16; 2] = [7685, 7687];

#[test]
fn origin_port_accepts_null_zero_and_unprivileged_ports_but_never_an_api_port() {
    assert_eq!(parse_origin_port(None, &API_PORTS), Ok(None));
    assert_eq!(parse_origin_port(Some(&json!(null)), &API_PORTS), Ok(None));
    assert_eq!(parse_origin_port(Some(&json!(0)), &API_PORTS), Ok(Some(0)));
    assert_eq!(
        parse_origin_port(Some(&json!(23000)), &API_PORTS),
        Ok(Some(23000))
    );
    for bad in [
        json!(7685),
        json!(7687),
        json!(80),
        json!(1023),
        json!(70000),
        json!(-1),
        json!(1.5),
        json!("17685"),
        json!(true),
    ] {
        assert!(parse_origin_port(Some(&bad), &API_PORTS).is_err(), "{bad}");
    }
}

#[test]
fn api_port_may_not_later_move_onto_the_pinned_origin_port() {
    assert!(check_api_port_against_origin_port(23000, Some(23000)).is_err());
    assert!(check_api_port_against_origin_port(23000, Some(24000)).is_ok());
    assert!(check_api_port_against_origin_port(23000, None).is_ok());
    assert!(check_api_port_against_origin_port(0, Some(0)).is_ok());
}
