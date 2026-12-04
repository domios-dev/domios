use codeterm_pty::pty::input_mode::{encode_action_key, encode_key_frame, KeyReader};

#[test]
fn declared_stop_key_is_written_as_the_same_key_event_as_the_esc_action() {
    for reader in [KeyReader::Program, KeyReader::LineEditor] {
        assert_eq!(
            encode_key_frame(b"\x1b", true, true, reader),
            encode_action_key("esc", true, true, reader)
        );
    }
    assert_eq!(
        encode_key_frame(b"\x1b", true, true, KeyReader::Program).unwrap(),
        b"\x1b[27;0;27;1;0;1_\x1b[27;0;27;0;0;1_"
    );
}

#[test]
fn ctrl_c_carries_the_control_character_to_a_program() {
    assert_eq!(
        encode_key_frame(b"\x03", true, true, KeyReader::Program).unwrap(),
        b"\x1b[67;0;3;1;8;1_\x1b[67;0;3;0;8;1_"
    );
    assert_eq!(
        encode_key_frame(b"\x03", true, true, KeyReader::LineEditor).unwrap(),
        b"\x1b[67;0;99;1;8;1_\x1b[67;0;99;0;8;1_"
    );
}

#[test]
fn unix_unnegotiated_windows_and_longer_frames_remain_byte_exact() {
    for (windows, win32) in [(false, false), (false, true), (true, false)] {
        for (key, byte) in [("ctrl-c", 3), ("esc", 0x1b)] {
            assert_eq!(
                encode_key_frame(&[byte], windows, win32, KeyReader::Program),
                None
            );
            assert_eq!(
                encode_action_key(key, windows, win32, KeyReader::Program),
                Some(vec![byte])
            );
        }
    }
    for frame in [
        b"\x1b[A".as_slice(),
        b"\x1b\x1b",
        b"text\x03",
        b"\x1b[200~\x03\x1b[201~",
    ] {
        assert_eq!(
            encode_key_frame(frame, true, true, KeyReader::Program),
            None
        );
    }
}
