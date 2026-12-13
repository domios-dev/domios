use super::*;

#[test]
fn the_answer_carries_state_and_numbers_only() {
    let reading = Reading {
        cpu_percent: Some(12.34),
        window: Duration::from_secs(30),
        memory: measured_memory(2, 10),
        disk: None,
    };
    let value =
        serde_json::to_value(MachineLoad::new(MachineState::LowMemory, 8, &reading)).unwrap();
    assert_eq!(
        value,
        serde_json::json!({
            "state": "low_memory",
            "cpu_percent": 12.3,
            "cpu_window_ms": 30_000,
            "cpus": 8,
            "memory_available_bytes": 2,
            "memory_total_bytes": 10,
            "disk_free_bytes": null,
            "disk_total_bytes": null,
        })
    );
}

#[test]
fn a_failed_memory_query_is_unmeasured() {
    assert_eq!(measured_memory(0, 10), None);
    assert_eq!(measured_memory(0, 0), None);
}

#[test]
fn disk_capacity_reads_a_real_volume_and_refuses_a_missing_path() {
    let dir = tempfile::tempdir().unwrap();
    let disk = disk_capacity(dir.path()).expect("temp volume answers");
    assert!(disk.total_bytes > 0 && disk.free_bytes <= disk.total_bytes);
    assert_eq!(disk_capacity(&dir.path().join("absent")), None);
}
