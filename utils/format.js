export function formatPkr(amount) {
  return `PKR ${Number(amount || 0).toLocaleString('en-PK')}`
}

export function formatCompactPkr(amount) {
  const value = Number(amount || 0)
  if (Math.abs(value) >= 1000000) return `PKR ${(value / 1000000).toFixed(value % 1000000 === 0 ? 0 : 1)}M`
  if (Math.abs(value) >= 1000) return `PKR ${Math.round(value / 1000)}K`
  return formatPkr(value)
}
