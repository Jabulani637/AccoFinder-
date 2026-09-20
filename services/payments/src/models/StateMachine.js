'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * StateMachine — CONTRACTS §5, in one place, so no repository or controller can
 * invent a transition.
 *
 *   charge.status:      pending → auth → paid | failed;  paid → refunded (staff)
 *   payout.status:      pending → in_transit → paid | reversed
 *   subscription:       active → past_due (invoice failed) → canceled; renews via webhook
 *
 * `path(from,to)` returns the ordered hops to get there and is what makes the webhook
 * handler robust without letting it skip a step: a `charge.success` delivery that
 * arrives while our row is still `pending` walks pending → auth → paid, writing one
 * money_history row per hop. Missing an intermediate webhook is therefore survivable,
 * but an illegal move (paid → pending, canceled → active) is still a 409.
 */
class StateMachine {
  /** @param {{name:string, states:string[], edges:Object<string,string[]>, label?:string}} spec */
  constructor({ name, states, edges, label }) {
    this.name = name;
    this.label = label || name;
    this.states = states;
    this.edges = edges;
    for (const [from, targets] of Object.entries(edges)) {
      if (!states.includes(from)) throw new Error(`${name}: unknown from-state ${from}`);
      for (const to of targets) {
        if (!states.includes(to)) throw new Error(`${name}: unknown to-state ${to}`);
      }
    }
  }

  isState(value) {
    return this.states.includes(String(value));
  }

  /** Direct edge only. */
  allows(from, to) {
    return (this.edges[String(from)] || []).includes(String(to));
  }

  /** Legal next states from here (used by the UI to decide what a row can still do). */
  nextStates(from) {
    return [...(this.edges[String(from)] || [])];
  }

  isTerminal(from) {
    return this.nextStates(from).length === 0;
  }

  /**
   * Shortest legal path from → to as an array of hops `[{from,to},…]`, [] when already
   * there, null when unreachable. Breadth-first over `edges`.
   */
  path(from, to) {
    const start = String(from);
    const goal = String(to);
    if (start === goal) return [];
    if (!this.isState(start) || !this.isState(goal)) return null;
    const queue = [[start]];
    const seen = new Set([start]);
    while (queue.length) {
      const route = queue.shift();
      const current = route[route.length - 1];
      for (const next of this.nextStates(current)) {
        if (seen.has(next)) continue;
        const extended = [...route, next];
        if (next === goal) {
          const hops = [];
          for (let i = 1; i < extended.length; i += 1) hops.push({ from: extended[i - 1], to: extended[i] });
          return hops;
        }
        seen.add(next);
        queue.push(extended);
      }
    }
    return null;
  }

  /** Validate + describe, throwing the platform's 409 invalid_transition (§5). */
  requirePath(from, to) {
    const hops = this.path(from, to);
    if (hops === null) {
      throw HttpError.invalidTransition(from, to, this.label);
    }
    return hops;
  }
}

module.exports = { StateMachine };
