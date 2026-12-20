export const DEFAULT_CURRENCY = 'INR';

export function formatINR(amount, { maximumFractionDigits } = {}) {
  const num = Number(amount);
  const safe = Number.isFinite(num) ? num : 0;
  const maxFrac =
    typeof maximumFractionDigits === 'number'
      ? maximumFractionDigits
      : Number.isInteger(safe)
        ? 0
        : 2;

  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: 0,
    maximumFractionDigits: maxFrac,
  }).format(safe);
}

export function formatCurrencyValue(
  amount,
  currency = DEFAULT_CURRENCY,
  { maximumFractionDigits } = {}
) {
  const num = Number(amount);
  const safe = Number.isFinite(num) ? num : 0;
  const code = String(currency || DEFAULT_CURRENCY).toUpperCase().trim() || DEFAULT_CURRENCY;
  const locale = code === 'INR' ? 'en-IN' : 'en-US';
  const maxFrac =
    typeof maximumFractionDigits === 'number'
      ? maximumFractionDigits
      : Number.isInteger(safe)
        ? 0
        : 2;

  try {
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: code,
      minimumFractionDigits: 0,
      maximumFractionDigits: maxFrac,
    }).format(safe);
  } catch {
    return `${code} ${safe.toLocaleString(locale, { maximumFractionDigits: maxFrac })}`;
  }
}

