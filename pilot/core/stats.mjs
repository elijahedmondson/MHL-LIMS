// Descriptive statistics for study summaries (organ weights, clinical pathology).
// Pure functions: used by the server and by the standalone browser build.

const T975 = [null, 12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131,
  2.12, 2.11, 2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042];

// Two-sided 95% critical value of Student's t for the given degrees of freedom.
export function tCritical95(df) {
  if (df < 1) return null;
  if (df <= 30) return T975[df];
  if (df <= 40) return 2.021;
  if (df <= 60) return 2.0;
  if (df <= 120) return 1.98;
  return 1.96;
}

// n, mean, SD and 95% confidence interval of the mean. Ignores null/NaN values.
export function describe(values) {
  const xs = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  const n = xs.length;
  if (n === 0) return { n: 0, mean: null, sd: null, ciLow: null, ciHigh: null };
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  if (n === 1) return { n, mean, sd: null, ciLow: null, ciHigh: null };
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1));
  const half = tCritical95(n - 1) * (sd / Math.sqrt(n));
  return { n, mean, sd, ciLow: mean - half, ciHigh: mean + half };
}

// Rounds for display without trailing noise (e.g. 0.12345 -> 0.1235 with 4 significant digits).
export function sig(value, digits = 4) {
  if (value == null || !Number.isFinite(value)) return null;
  if (value === 0) return 0;
  return Number(value.toPrecision(digits));
}

// Two-sided Fisher's exact test for the 2x2 table [[a, b], [c, d]] (for incidence: affected and unaffected animals in a
// group, then in the reference group). The p value is the total probability, with the margins fixed, of the tables no
// more likely than the one observed. Returns null if a row or column is empty.
export function fisherExact(a, b, c, d) {
  const cells = [a, b, c, d];
  if (cells.some((x) => !Number.isInteger(x) || x < 0)) return null;
  const n = a + b + c + d;
  const row1 = a + b; const col1 = a + c;
  if (!row1 || !col1 || row1 === n || col1 === n) return null;
  const lf = [0];
  for (let i = 1; i <= n; i++) lf[i] = lf[i - 1] + Math.log(i);
  const logP = (x) => lf[row1] + lf[n - row1] + lf[col1] + lf[n - col1] - lf[n] - lf[x] - lf[row1 - x] - lf[col1 - x] - lf[n - row1 - col1 + x];
  const observed = logP(a);
  let p = 0;
  for (let x = Math.max(0, row1 + col1 - n); x <= Math.min(row1, col1); x++) {
    const lp = logP(x);
    if (lp <= observed + 1e-7) p += Math.exp(lp);
  }
  return Math.min(1, Math.round(p * 1e12) / 1e12);   // rounding noise from adding the terms
}

// ---------- Dunnett's test (open question 55) ----------
// Standard normal distribution function, from the complementary error function (W. J. Cody's rational
// approximations as in Numerical Recipes erfcc; relative error under 1.2e-7).
function erfc(x) {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const r = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807
    + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? r : 2 - r;
}
export const normalCdf = (x) => 0.5 * erfc(-x / Math.SQRT2);
function logGamma(x) {
  const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = x; const tmp = x + 5.5 - (x + 0.5) * Math.log(x + 5.5);
  let ser = 1.000000000190015;
  for (const k of c) ser += k / ++y;
  return -tmp + Math.log((2.5066282746310005 * ser) / x);
}
// Simpson's rule on [a, b] with n (even) intervals.
function simpson(f, a, b, n) {
  const h = (b - a) / n;
  let s = f(a) + f(b);
  for (let i = 1; i < n; i++) s += (i % 2 ? 4 : 2) * f(a + i * h);
  return (s * h) / 3;
}
// P(max |T_i| < c) for Dunnett's statistics T_i = (mean_i - mean_control) / (s * sqrt(1/n_i + 1/n_control)), whose
// correlations are lambda_i * lambda_j with lambda_i = sqrt(n_i / (n_i + n_control)), and df degrees of freedom for s.
export function dunnettProbability(c, lambdas, df) {
  const inner = (cs) => simpson((z) => {
    let p = Math.exp(-z * z / 2) / Math.sqrt(2 * Math.PI);
    for (const l of lambdas) {
      const r = Math.sqrt(1 - l * l);
      p *= normalCdf((cs - l * z) / r) - normalCdf((-cs - l * z) / r);
      if (p < 1e-300) return 0;
    }
    return p;
  }, -7, 7, 112);
  if (!Number.isFinite(df) || df > 2000) return inner(c);
  // s = sqrt(chi-square(df) / df): density df^(df/2) s^(df-1) e^(-df s^2 / 2) / (Gamma(df/2) 2^(df/2 - 1)).
  const logK = (df / 2) * Math.log(df) - logGamma(df / 2) - (df / 2 - 1) * Math.LN2;
  const dens = (s) => (s <= 0 ? 0 : Math.exp(logK + (df - 1) * Math.log(s) - (df * s * s) / 2));
  const lo = Math.max(0, 1 - 9 / Math.sqrt(df)); const hi = 1 + 9 / Math.sqrt(df) + (df < 4 ? 4 : 0);
  const f = (s) => { const d = dens(s); return d ? d * inner(c * s) : 0; };
  // Few degrees of freedom: most of the change is at small s (c is large), so that part gets a finer grid.
  if (df < 4) { const cut = Math.min(hi, 6 / c); return Math.min(1, simpson(f, 0, cut, 160) + simpson(f, cut, hi, 120)); }
  return Math.min(1, simpson(f, lo, hi, 80));
}
// Dunnett's test of each group against the control: groups = [[values], ...], control = its index. Returns, for each
// group, { diff, t, p } (p two-sided, adjusted for the comparisons with the control), or null for the control and for
// groups with no values. Uses the pooled variance of all the groups (one-way ANOVA), as Dunnett's test does.
export function dunnett(groups, control) {
  const xs = groups.map((g) => (g || []).filter((v) => typeof v === 'number' && Number.isFinite(v)));
  const used = xs.map((g, i) => ({ g, i })).filter(({ g }) => g.length > 0);
  const out = xs.map(() => null);
  if (!xs[control]?.length || used.length < 2) return out;
  const n = used.reduce((a, { g }) => a + g.length, 0);
  const df = n - used.length;
  if (df < 1) return out;
  const mean = (g) => g.reduce((a, b) => a + b, 0) / g.length;
  const sse = used.reduce((a, { g }) => { const m = mean(g); return a + g.reduce((b, v) => b + (v - m) ** 2, 0); }, 0);
  const s = Math.sqrt(sse / df);
  if (!(s > 0)) return out;   // no variation within any group: no test
  const n0 = xs[control].length; const m0 = mean(xs[control]);
  const others = used.filter(({ i }) => i !== control);
  const lambdas = others.map(({ g }) => Math.sqrt(g.length / (g.length + n0)));
  for (const { g, i } of others) {
    const diff = mean(g) - m0;
    const se = s * Math.sqrt(1 / g.length + 1 / n0);
    const t = diff / se;
    const p = Math.max(0, Math.min(1, 1 - dunnettProbability(Math.abs(t), lambdas, df)));
    out[i] = { diff, t, p: Math.round(p * 1e6) / 1e6 };
  }
  return out;
}
