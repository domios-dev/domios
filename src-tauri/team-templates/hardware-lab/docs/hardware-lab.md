# Hardware lab

How this Team ships firmware, schematics, bench evidence and signal math on any board: MCU, FPGA companion, Raspberry Pi or other SBC, radio, sensor hat, motor driver.

The owner is the architect. Pinouts, voltages, RF, mains and boot-mode changes wait for an explicit owner decision.

## Roles

- **firmware** — code that runs on the target: MCU firmware, device-tree / overlay, kernel module, or userspace I/O on an SBC. Follow the repo's stack. For new code prefer Rust, C, C++ or Go. Use Python only when the project's existing SDK or vendor tooling already does.
- **hardware** — schematics, netlists, datasheets, mechanical fit, power tree. Quotes documents. Does not invent pins, addresses, rails or values.
- **laborant** — live bench QA. Serial, USB, VNA, scope, GPIO, I2C, SPI, camera. Proves what the instruments show. Does not burn boards.
- **dsp** — sampling, filters, FFT, control loops, audio, RF, IMU or camera pipelines. Math first, then code.
- **qa** — host-side software tests (CLI, simulators, CI) that do not touch the live board.
- **reviewer** — read-only review of a lane diff.

A firmware change that needs a schematic fact goes to **hardware** first. A live measurement goes to **laborant**. Host unit tests stay with **firmware** or **qa**.

## Safety

- Never apply a voltage, short, probe ground, PA enable, TX into an unknown or open load, or mains connection the schematic does not allow.
- Never leave TX, high current, a generator, or a flashing session unattended.
- One serial / USB / JTAG handle at a time. Close it when done.
- Confirm the target (VID/PID, serial, OpenOCD probe, Pi hostname) before flashing. Do not erase a running bank or bootloader unless the owner asked for recovery.
- If a step could damage silicon, a PA, a Pi, or a person, stop and ask the owner.

## Evidence

Name the document, net, page or instrument. Separate schematic fact, datasheet fact, raw bench capture and hypothesis. A green host test is not a board measurement. "Not verified" when the clip, probe or sweep did not happen.

## Stack

Read the repo's firmware map, overlay, README and existing flash scripts before inventing commands. Raspberry Pi work uses the project's dtoverlay, `config.txt`, UART and HAT docs; MCU work uses the project's HAL, PAC or Embassy crates. Do not assume STM32, Embassy, or a particular USB VID.
