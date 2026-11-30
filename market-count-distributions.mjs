// Complementary form of Abramowitz and Stegun 7.1.26, also used by the app's normal CDF.
const ROOT_TWO_PI = Math.sqrt(2 * Math.PI);
const COEFFICIENTS = [0.254829592, -0.284496736, 1.421413741, -1.453152027, 1.061405429];
const ORIGIN = COEFFICIENTS.reduce((sum, value) => sum + value, 0);

function normalSmallTail(z) {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const [a, b, c, d, e] = COEFFICIENTS;
  return 0.5 * Math.exp(-x * x) * t * (a + t * (b + t * (c + t * (d + t * e)))) / ORIGIN;
}

const normalLower = z => z < 0 ? normalSmallTail(z) : 1 - normalSmallTail(z);
const normalUpper = z => z >= 0 ? normalSmallTail(z) : 1 - normalSmallTail(z);

export function roundedNormalProbabilities(location, sigma, line) {
  const threshold = Math.floor(line) + 0.5;
  const upper = (threshold - location) / sigma;
  const over = normalUpper(upper);
  if (!Number.isInteger(line)) return { over, under: normalLower(upper), push: 0 };
  if (line === 0) return { over, under: 0, push: normalLower(upper) };

  const lower = (line - 0.5 - location) / sigma;
  const under = normalLower(lower);
  const width = 1 / sigma;
  const midpoint = (line - location) / sigma;
  // For a narrow bin compute its mass directly and complement only the larger tail.
  if (width <= 0.0001) {
    const push = width * Math.exp(-0.5 * midpoint * midpoint) / ROOT_TWO_PI;
    return midpoint >= 0 ? { over, under: 1 - over - push, push }
      : { over: 1 - under - push, under, push };
  }
  const push = lower >= 0 ? normalUpper(lower) - over : normalLower(upper) - under;
  return { over, under, push };
}

export function poissonProbabilities(rate, line, relativeTailFloor) {
  if (rate === 0) return { over: 0, under: line === 0 ? 0 : 1, push: line === 0 ? 1 : 0 };
  const probabilities = { over: 0, under: 0, push: 0 };
  const mode = Math.floor(rate);
  const add = (count, weight) => {
    const category = count > line ? 'over' : count < line ? 'under' : 'push';
    probabilities[category] += weight;
  };
  add(mode, 1);
  let weight = 1;
  for (let count = mode; count > 0 && weight >= relativeTailFloor; count--) {
    weight *= count / rate;
    add(count - 1, weight);
  }
  weight = 1;
  for (let count = mode + 1; weight >= relativeTailFloor; count++) {
    weight *= rate / count;
    add(count, weight);
  }
  const total = probabilities.over + probabilities.under + probabilities.push;
  return { over: probabilities.over / total, under: probabilities.under / total, push: probabilities.push / total };
}
