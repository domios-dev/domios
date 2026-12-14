use super::*;

const IDLE: Reading = Reading {
    cpu_percent: Some(10.0),
    window: Duration::from_secs(30),
    memory: Some(Capacity {
        free_bytes: 14 * GIB,
        total_bytes: 31 * GIB,
    }),
    disk: Some(Capacity {
        free_bytes: 200 * GIB,
        total_bytes: 1000 * GIB,
    }),
};

fn cpu(percent: f64) -> Reading {
    Reading {
        cpu_percent: Some(percent),
        ..IDLE
    }
}

fn memory(free_bytes: u64, total_bytes: u64) -> Reading {
    Reading {
        memory: Some(Capacity {
            free_bytes,
            total_bytes,
        }),
        ..IDLE
    }
}

fn disk(free_bytes: u64, total_bytes: u64) -> Reading {
    Reading {
        disk: Some(Capacity {
            free_bytes,
            total_bytes,
        }),
        ..IDLE
    }
}

#[test]
fn a_cpu_spike_shorter_than_the_hold_never_warns() {
    let mut model = PressureModel::default();
    for _ in 0..4 {
        for _ in 0..5 {
            assert_eq!(model.observe(&cpu(100.0)), MachineState::Ok);
        }
        assert_eq!(model.observe(&cpu(60.0)), MachineState::Ok);
    }
}

#[test]
fn sustained_cpu_warns_and_clears_only_after_a_calm_hold() {
    let mut model = PressureModel::default();
    for _ in 0..5 {
        model.observe(&cpu(95.0));
    }
    assert_eq!(model.observe(&cpu(95.0)), MachineState::Overloaded);
    assert_eq!(model.observe(&cpu(80.0)), MachineState::Overloaded);
    let brief_calm = Reading {
        window: Duration::from_secs(10),
        ..cpu(20.0)
    };
    assert_eq!(model.observe(&brief_calm), MachineState::Overloaded);
    assert_eq!(model.observe(&cpu(95.0)), MachineState::Overloaded);
    assert_eq!(model.observe(&cpu(20.0)), MachineState::Ok);
}

#[test]
fn memory_and_disk_warn_at_once_and_clear_above_a_higher_level() {
    let mut model = PressureModel::default();
    assert_eq!(model.observe(&memory(3 * GIB, 31 * GIB)), MachineState::Ok);
    assert_eq!(
        model.observe(&memory(2 * GIB, 31 * GIB)),
        MachineState::LowMemory
    );
    assert_eq!(
        model.observe(&memory(4 * GIB, 31 * GIB)),
        MachineState::LowMemory
    );
    assert_eq!(model.observe(&memory(5 * GIB, 31 * GIB)), MachineState::Ok);

    assert_eq!(
        model.observe(&disk(14 * GIB, 1000 * GIB)),
        MachineState::LowDisk
    );
    assert_eq!(
        model.observe(&disk(20 * GIB, 1000 * GIB)),
        MachineState::LowDisk
    );
    assert_eq!(model.observe(&disk(23 * GIB, 1000 * GIB)), MachineState::Ok);
}

#[test]
fn small_machines_are_judged_by_share() {
    let mut model = PressureModel::default();
    assert_eq!(model.observe(&memory(GIB, 4 * GIB)), MachineState::Ok);
    assert_eq!(model.observe(&disk(5 * GIB, 20 * GIB)), MachineState::Ok);
    assert_eq!(model.observe(&disk(GIB, 20 * GIB)), MachineState::LowDisk);
}

#[test]
fn unmeasured_values_never_report_pressure() {
    let mut model = PressureModel::default();
    for _ in 0..6 {
        model.observe(&cpu(100.0));
    }
    let unmeasured = Reading {
        cpu_percent: None,
        memory: None,
        disk: None,
        ..IDLE
    };
    assert_eq!(model.observe(&unmeasured), MachineState::Ok);
}

#[test]
fn memory_outranks_disk_which_outranks_cpu() {
    let mut model = PressureModel::default();
    let mut all = Reading {
        memory: memory(GIB, 31 * GIB).memory,
        disk: disk(GIB, 1000 * GIB).disk,
        ..cpu(100.0)
    };
    for _ in 0..6 {
        assert_eq!(model.observe(&all), MachineState::LowMemory);
    }
    all.memory = IDLE.memory;
    assert_eq!(model.observe(&all), MachineState::LowDisk);
    all.disk = IDLE.disk;
    assert_eq!(model.observe(&all), MachineState::Overloaded);
}
