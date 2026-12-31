import type { GenerationQuotaNamespaceLike } from '../generation-quota.js';
import type { LunaBudget } from './luna.js';

// Billionths of a dollar. Leave a margin below one cent per accepted result.
export const LUNA_JOB_LIMIT = 9_900_000;
type Charge =
  { action: 'reserve' | 'settle'; id: string; amount: number } | { action: 'delivered' };

// The quota object serializes this transaction. It holds *all* paid requests
// since the last successful owner generation, including failed jobs. Even a
// crash or an unconfirmed charge leaves its maximum in the next job's budget.
export function updateLunaBudget(sql: SqlStorage, input: unknown): boolean {
  if (!input || typeof input !== 'object' || !('action' in input)) return false;
  sql.exec(
    'CREATE TABLE IF NOT EXISTS luna_charges (id TEXT PRIMARY KEY, amount INTEGER NOT NULL)',
  );
  if (input.action === 'delivered') {
    // This one result covers the entire bounded interval. A late settlement
    // may reduce a matching hold only, never one from another interval.
    sql.exec('DELETE FROM luna_charges');
    return true;
  }
  if (
    !('id' in input) ||
    typeof input.id !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(input.id) ||
    !('amount' in input) ||
    typeof input.amount !== 'number' ||
    !Number.isSafeInteger(input.amount) ||
    input.amount < 0 ||
    input.amount > LUNA_JOB_LIMIT
  )
    return false;
  if (input.action === 'settle') {
    sql.exec(
      'UPDATE luna_charges SET amount = MIN(amount, ?) WHERE id = ?',
      input.amount,
      input.id,
    );
    return true;
  }
  if (input.action !== 'reserve' || input.amount === 0) return false;
  const { used } = sql
    .exec<{ used: number }>('SELECT COALESCE(SUM(amount),0) AS used FROM luna_charges')
    .one();
  if (input.amount + used > LUNA_JOB_LIMIT) return false;
  sql.exec('INSERT INTO luna_charges (id,amount) VALUES (?,?)', input.id, input.amount);
  return true;
}

async function charge(namespace: GenerationQuotaNamespaceLike, input: Charge) {
  const response = await namespace.getByName('generation-quota').fetch(
    new Request('https://generation-quota.internal/luna', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  );
  return response.ok && (await response.json()) === true;
}

export async function creditOwnerSummary(namespace: GenerationQuotaNamespaceLike) {
  if (!(await charge(namespace, { action: 'delivered' })))
    throw new Error('Luna credit unavailable');
}

// A second independent bound applies to each job, even when other jobs
// complete between its initial call and its one permitted correction.
export class JobBudget implements LunaBudget {
  private held?: { id: string; amount: number };
  private spent = 0;
  constructor(private readonly namespace: GenerationQuotaNamespaceLike) {}

  async reserve(amount: number) {
    if (
      this.held ||
      !Number.isSafeInteger(amount) ||
      amount <= 0 ||
      this.spent + amount > LUNA_JOB_LIMIT
    )
      return false;
    const id = crypto.randomUUID();
    this.held = { id, amount };
    return charge(this.namespace, { action: 'reserve', id, amount });
  }

  async settle(amount: number) {
    const hold = this.held;
    if (
      !hold ||
      !Number.isSafeInteger(amount) ||
      amount < 0 ||
      amount > hold.amount ||
      !(await charge(this.namespace, { action: 'settle', id: hold.id, amount }))
    ) {
      throw new Error('Invalid Luna settlement');
    }
    this.spent += amount;
    this.held = undefined;
  }
}
