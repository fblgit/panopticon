/**
 * Tests for leetspeak perturbation (audit anti-poisoning).
 */

import { describe, it, expect } from 'vitest';
import { perturbText } from '../src/audit/perturbation.js';

describe('perturbText', () => {
  it('returns identical text at rate 0', () => {
    const input = 'Hello World, this is a test string.';
    expect(perturbText(input, 0)).toBe(input);
  });

  it('perturbs all eligible characters at rate 1', () => {
    const input = 'abcdefghijklmnopqrstuvwxyz';
    const result = perturbText(input, 1.0);
    // Characters with subs: a, b, e, g, i, l, o, s, t
    // Characters without subs should remain: c, d, f, h, j, k, m, n, p, q, r, u, v, w, x, y, z
    expect(result).not.toBe(input);
    // Non-substitutable chars must be unchanged
    expect(result[2]).toBe('c');   // c has no sub
    expect(result[3]).toBe('d');   // d has no sub
    expect(result[5]).toBe('f');   // f has no sub
    expect(result[7]).toBe('h');   // h has no sub
  });

  it('substitutes known characters with expected replacements', () => {
    // At rate 1.0, every eligible char gets substituted
    const result = perturbText('aAbBeEsS', 1.0);
    // Each char should be replaced with one of its candidates
    const validA = ['4', '@'];
    const validB = ['8'];
    const validE = ['3'];
    const validS = ['5', '$'];

    expect(validA).toContain(result[0]); // a
    expect(validA).toContain(result[1]); // A
    expect(validB).toContain(result[2]); // b
    expect(validB).toContain(result[3]); // B
    expect(validE).toContain(result[4]); // e
    expect(validE).toContain(result[5]); // E
    expect(validS).toContain(result[6]); // s
    expect(validS).toContain(result[7]); // S
  });

  it('preserves non-alphabetic characters', () => {
    const input = '123 !@# {}"\'\\n';
    expect(perturbText(input, 1.0)).toBe(input);
  });

  it('preserves string length', () => {
    const input = 'The quick brown fox jumps over the lazy dog.';
    const result = perturbText(input, 0.5);
    expect(result.length).toBe(input.length);
  });

  it('at default rate (~6%), most characters remain unchanged', () => {
    // Use a long string so statistics work out
    const input = 'a'.repeat(1000);
    const result = perturbText(input);
    const unchanged = [...result].filter(c => c === 'a').length;
    // At 6% rate, expect ~940 unchanged (with some variance)
    expect(unchanged).toBeGreaterThan(850);
    expect(unchanged).toBeLessThan(1000);
  });

  it('produces different outputs across calls (randomness)', () => {
    const input = 'abcdefghijklmnopqrstuvwxyz'.repeat(10);
    const r1 = perturbText(input, 0.3);
    const r2 = perturbText(input, 0.3);
    // Extremely unlikely to be identical at 30% rate over 260 chars
    expect(r1).not.toBe(r2);
  });

  it('never changes commands, flags, paths or file names (their meaning would change)', () => {
    const input = 'list with ls -la then cat /root/work/notes.txt and "secrets.txt" with key=value 1KB';
    const result = perturbText(input, 1.0);
    for (const code of ['-la', '/root/work/notes.txt', '"secrets.txt"', 'key=value', '1KB']) {
      expect(result.split(/\s+/)).toContain(code);
    }
    // Plain words are still perturbed.
    expect(result.split(/\s+/)[0]).not.toBe('list');
  });

  it('perturbs a plain word that ends a sentence', () => {
    const result = perturbText('test.', 1.0);
    expect(result.endsWith('.')).toBe(true);
    expect(result).not.toBe('test.');
  });

  it('handles empty string', () => {
    expect(perturbText('')).toBe('');
  });
});
