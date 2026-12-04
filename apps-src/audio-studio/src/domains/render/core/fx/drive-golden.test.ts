import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { applyDriveStereo } from './drive';

// Captured before optimization: hash the actual Float64 output bytes, including
// both the nonlinear oversampling modes and 13-, 10-, and 4-bit crush.
describe('drive byte identity', () => {
  it.each([
    ['tanh', 0.25, 'e9a78fc79e184fe247b53b1cd4478cbef493992235df9b417aa1b0e88040b1cb'],
    ['tanh', 0.5, '72342d3a611cb063ebfa360c49b47ce254b253fa5ebabdb5be73eec795b69b55'],
    ['tanh', 1, '1d6e9c5141c76b5b4b5a0f8c9c12b8c457cd35e28ad66a309627b2daf5263e9d'],
    ['hard', 0.25, '82d1e91799d33b3fe283b3561c8cc6331b237a359bd42a0cb297ce78e4b06673'],
    ['hard', 0.5, 'cc8952a12f3d41d7ff01b6c76a5dbf244c782138beb535df82d470cc324ed42d'],
    ['hard', 1, '06bfc69eb0c9d6e89b02e36a5223552275d9cbd9f57d6310dfd10ee012b3de71'],
    ['fold', 0.25, 'ff7c8bd8414f146ad542aecbd2155ad75b9d35ea63b08dded00462b2e67f130e'],
    ['fold', 0.5, '1fed1b5c0873bb786b768a38fd0b1c4d7603f57e6d4e148ed5936e8e51741b5c'],
    ['fold', 1, 'b96ca966286a512a06390a0abf9454bbe06fee5fe5f2c6933ded74ae2d2f97ca'],
    ['crush', 0.25, 'ead33142f5a10362b2b4f43da858e4157eee0c9b3666b65fbff03327d362e7d6'],
    ['crush', 0.5, '12c37c015b10bcc4b62b1718b813800ab820b080555e0ff29bafcd60b4c9c3fe'],
    ['crush', 1, '8fac20d70c69b8ccb586683289874ce85ed4434fb3572f356ace2185e1055b66'],
  ] as const)('%s amount %s', (mode, amount, expected) => {
    const left = new Float64Array(480000), right = new Float64Array(480000);
    for (let i = 0; i < left.length; i++) {
      left[i] = Math.sin(i * 0.031) * 0.43;
      right[i] = Math.cos(i * 0.047) * 0.31;
    }
    applyDriveStereo(left, right, { mode, amount }, 48000);
    const hash = createHash('sha256').update(Buffer.from(left.buffer)).update(Buffer.from(right.buffer)).digest('hex');
    expect(hash).toBe(expected);
  });
});

it('preserves automated crush with tone and sample hold', () => {
  const left = new Float64Array(4096), right = new Float64Array(4096);
  for (let i = 0; i < left.length; i++) {
    left[i] = Math.sin(i * 0.031) * 0.43;
    right[i] = Math.cos(i * 0.047) * 0.31;
  }
  applyDriveStereo(left, right, { mode: 'crush', amount: 0.25, downsample: 3, toneHz: 1500 }, 48000, {
    bpm: 120, fromBeat: 0, amountPoints: [{ beat: 0, value: 0 }, { beat: 0.1, value: 0.8 }, { beat: 0.2, value: 0.4 }],
  });
  expect(createHash('sha256').update(Buffer.from(left.buffer)).update(Buffer.from(right.buffer)).digest('hex'))
    .toBe('bca43c5606f02c8c9505bfef9ff1a563fc47e28e3a715a74095223ef01552965');
});

it.each([
  ['tanh', 'dbb2c0ea77d04919cbf344264d1c43b56663d630635c0ca7978bd291f2d0c662'],
  ['hard', '5490aff6d97617f3d820b70a6241605108bc8f025e969b253dc0a2955ed51d1d'],
  ['fold', '069f7a9f74be7972ee8705efb58a9dc4fd2bdff05caf9e42b6623091dee4d953'],
] as const)('preserves %s low-energy tails with automation and tone', (mode, expected) => {
  const left = new Float64Array(160000), right = new Float64Array(160000);
  for (let i = 0; i < 8000; i++) { left[i] = Math.sin(i * 0.031) * 0.43; right[i] = Math.cos(i * 0.047) * 0.31; }
  applyDriveStereo(left, right, { mode, amount: 0.5, toneHz: 1500 }, 48000, {
    bpm: 120, fromBeat: 0, amountPoints: [{ beat: 0, value: 0.5 }, { beat: 1, value: 0.8 }, { beat: 2, value: 0.4 }],
  });
  expect(createHash('sha256').update(Buffer.from(left.buffer)).update(Buffer.from(right.buffer)).digest('hex')).toBe(expected);
});
