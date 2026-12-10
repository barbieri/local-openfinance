export function confirmedDuplicateSql(
  role: 'all' | 'kept' | 'excluded',
  alias: 't' | 'a' | 'b' = 't',
): string {
  const roleSql =
    role === 'all'
      ? ''
      : role === 'kept'
        ? `AND p.survivor_id = ${alias}.id`
        : `AND p.survivor_id <> ${alias}.id`;
  return `EXISTS (SELECT 1 FROM transaction_duplicate_pairs p
    WHERE p.decision = 'duplicate' AND (p.first_id = ${alias}.id OR p.second_id = ${alias}.id) ${roleSql})`;
}
