use std::path::Path;

use super::{linux_show_items_args, windows_select_raw_arg};

#[test]
fn windows_select_strips_verbatim_prefix_and_quotes_spaces() {
    assert_eq!(
        windows_select_raw_arg(r"\\?\C:\Users\Owner\My Videos\clip 1.mp4").unwrap(),
        r#"/select,"C:\Users\Owner\My Videos\clip 1.mp4""#
    );
    assert_eq!(
        windows_select_raw_arg("C:/Users/Owner/My Videos/clip 1.mp4").unwrap(),
        r#"/select,"C:\Users\Owner\My Videos\clip 1.mp4""#
    );
    assert!(windows_select_raw_arg(r#"C:\bad"quote.mp4"#).is_err());
    assert!(windows_select_raw_arg("").is_err());
}

#[test]
fn linux_show_items_builds_freedesktop_dbus_call_with_encoded_uri() {
    #[cfg(unix)]
    let path = Path::new("/tmp/my videos/clip '1'.mp4");
    #[cfg(windows)]
    let path = Path::new(r"C:\tmp\my videos\clip '1'.mp4");

    let args = linux_show_items_args(path).expect("file URI args");
    assert_eq!(args[3], "org.freedesktop.FileManager1");
    assert_eq!(args[5], "/org/freedesktop/FileManager1");
    assert_eq!(args[7], "org.freedesktop.FileManager1.ShowItems");
    assert!(args[8].starts_with("['file://"));
    assert!(args[8].contains("my%20videos"));
    assert!(!args[8].contains("clip '1'"));
    assert_eq!(args[9], "");
}
