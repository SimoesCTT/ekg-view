/**
 * R-peak detection: Pan–Tompkins (1985) adapted to this app's signals.
 *
 * The previous detector used one global threshold (32% of the largest
 * sample). That fails in predictable ways on uploaded strips:
 *  - a tall T wave crosses 32% and is counted as a beat (rate doubles),
 *  - amplitude drift / a single artefact raises the bar for every beat,
 *  - baseline wander moves the whole signal relative to a fixed level.
 *
 * Pan–Tompkins instead emphasises QRS slope energy and adapts:
 *   1. derivative      — QRS complexes have the steepest slope in the ECG
 *   2. squaring        — makes it positive, amplifies QRS over P/T waves
 *   3. moving-window integration (~150 ms) — one hump per QRS complex
 *   4. dual adaptive thresholds (signal/noise peak estimates SPKI/NPKI,
 *      updated per candidate) with a 200 ms refractory period,
 *      T-wave discrimination by slope, and search-back at a lower
 *      threshold when an RR interval runs long (missed-beat recovery).
 *
 * Sample-rate handling: uploads arrive at many rates (CSV at 250–1000 Hz,
 * digitised paper at ~pixels). When the caller knows the rate we use it;
 * otherwise windows scale with strip length assuming a ~10 s rhythm strip,
 * which keeps the integration/refractory windows proportional.
 *
 * Complexity O(n) time, O(n) scratch. Returns sample indices of R peaks
 * (refined to the largest |sample| near each detected QRS), same contract
 * as the detector it replaces. Educational tool — not a diagnostic device.
 */

export interface RPeakOptions {
  /** Samples per second, when known. */
  sampleRateHz?: number;
}

export function detectRPeaksPanTompkins(
  signal: Float32Array,
  opts: RPeakOptions = {},
): number[] {
  const n = signal.length;
  if (n < 16) return [];

  const fs =
    opts.sampleRateHz && opts.sampleRateHz > 10
      ? opts.sampleRateHz
      : n / 10; // assume ~10 s strip
  const win = Math.max(3, Math.round(fs * 0.15)); // integration window
  const refractory = Math.max(4, Math.round(fs * 0.2)); // 200 ms blanking
  const tWaveWindow = Math.max(refractory, Math.round(fs * 0.36));

  // 1–2. Derivative (5-point, as in the original) then square.
  const energy = new Float64Array(n);
  for (let i = 4; i < n; i++) {
    const d =
      (2 * signal[i]! + signal[i - 1]! - signal[i - 3]! - 2 * signal[i - 4]!) / 8;
    energy[i] = d * d;
  }

  // 3. Moving-window integration via prefix sums: O(n).
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i]! + energy[i]!;
  const integrated = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - win);
    integrated[i] = (prefix[i + 1]! - prefix[lo]!) / win;
  }

  // Candidate humps: local maxima of the integrated signal.
  const candidates: number[] = [];
  for (let i = 1; i < n - 1; i++) {
    if (integrated[i]! >= integrated[i - 1]! && integrated[i]! > integrated[i + 1]!) {
      candidates.push(i);
    }
  }
  if (!candidates.length) return [];

  // 4. Adaptive thresholds. Seed from the first seconds (original paper
  // uses a 2 s learning phase; here: first 20% or 2 s, whichever larger).
  const learnEnd = Math.min(n, Math.max(Math.round(fs * 2), Math.round(n * 0.2)));
  let spki = 0;
  let npki = 0;
  let learnCount = 0;
  for (let i = 0; i < learnEnd; i++) {
    spki = Math.max(spki, integrated[i]!);
    npki += integrated[i]!;
    learnCount++;
  }
  npki = learnCount ? npki / learnCount : 0;
  if (spki <= 0) return [];

  const peaks: number[] = [];
  const rr: number[] = []; // recent RR intervals (samples), for search-back
  let lastPeak = -Infinity;
  let lastSlope = 0;

  const threshold1 = () => npki + 0.25 * (spki - npki);
  const threshold2 = () => 0.5 * threshold1();

  const slopeAt = (i: number): number => {
    let s = 0;
    const lo = Math.max(1, i - win);
    for (let j = lo; j <= i; j++) {
      s = Math.max(s, Math.abs(signal[j]! - signal[j - 1]!));
    }
    return s;
  };

  const accept = (i: number) => {
    if (peaks.length) {
      rr.push(i - peaks[peaks.length - 1]!);
      if (rr.length > 8) rr.shift();
    }
    peaks.push(i);
    lastPeak = i;
    lastSlope = slopeAt(i);
  };

  for (const i of candidates) {
    const v = integrated[i]!;
    if (i - lastPeak < refractory) {
      // Inside blanking: keep the stronger hump, drop the other.
      if (peaks.length && v > integrated[peaks[peaks.length - 1]!]!) {
        peaks[peaks.length - 1] = i;
        lastPeak = i;
        lastSlope = slopeAt(i);
      }
      continue;
    }

    // Search-back: RR overdue (>1.66× recent mean) → accept the best
    // candidate seen since the last beat if it clears threshold2.
    if (peaks.length && rr.length >= 2) {
      const meanRr = rr.reduce((a, b) => a + b, 0) / rr.length;
      if (i - lastPeak > 1.66 * meanRr && v > threshold2()) {
        spki = 0.25 * v + 0.75 * spki;
        accept(i);
        continue;
      }
    }

    if (v > threshold1()) {
      // T-wave discrimination: a hump soon after a QRS whose slope is
      // less than half the QRS slope is a T wave, not a new beat.
      if (i - lastPeak < tWaveWindow && slopeAt(i) < 0.5 * lastSlope) {
        npki = 0.125 * v + 0.875 * npki;
        continue;
      }
      spki = 0.125 * v + 0.875 * spki;
      accept(i);
    } else {
      npki = 0.125 * v + 0.875 * npki;
    }
  }

  // Refine each detection to the actual R apex: largest |sample| within
  // one integration window before the integrated hump (integration lags).
  return peaks.map((p) => {
    let best = p;
    let bestAbs = -1;
    for (let j = Math.max(0, p - win); j <= Math.min(n - 1, p + Math.floor(win / 4)); j++) {
      const a = Math.abs(signal[j]!);
      if (a > bestAbs) {
        bestAbs = a;
        best = j;
      }
    }
    return best;
  });
}

/**
 * HRV summary from RR intervals (seconds). Time-domain measures per
 * Task Force (1996): SDNN, RMSSD, pNN50. Returns null with <3 intervals
 * (statistics would be meaningless). Educational, not diagnostic.
 */
export interface HrvSummary {
  meanRrSec: number;
  bpm: number;
  sdnnMs: number;
  rmssdMs: number;
  pnn50Pct: number;
  intervals: number;
}

export function hrvFromPeaks(peaks: number[], sampleRateHz: number): HrvSummary | null {
  if (peaks.length < 4 || !(sampleRateHz > 0)) return null;
  const rrSec: number[] = [];
  for (let i = 1; i < peaks.length; i++) {
    const dt = (peaks[i]! - peaks[i - 1]!) / sampleRateHz;
    if (dt > 0.25 && dt < 2.5) rrSec.push(dt);
  }
  if (rrSec.length < 3) return null;
  const mean = rrSec.reduce((a, b) => a + b, 0) / rrSec.length;
  const variance = rrSec.reduce((a, b) => a + (b - mean) ** 2, 0) / rrSec.length;
  let sqDiff = 0;
  let nn50 = 0;
  for (let i = 1; i < rrSec.length; i++) {
    const d = rrSec[i]! - rrSec[i - 1]!;
    sqDiff += d * d;
    if (Math.abs(d) > 0.05) nn50++;
  }
  return {
    meanRrSec: mean,
    bpm: 60 / mean,
    sdnnMs: Math.sqrt(variance) * 1000,
    rmssdMs: Math.sqrt(sqDiff / (rrSec.length - 1)) * 1000,
    pnn50Pct: (nn50 / (rrSec.length - 1)) * 100,
    intervals: rrSec.length,
  };
}
