import { describe, expect, it } from 'vitest';
import { jurisdictionOf, saveProblem, suggestId, targetFromLink } from './discussion-admin';
import { targetHref } from './discussions';
import { stateBillHref } from './paths';

describe('the discussions admin page', () => {
  it.each([
    ['bill', '119-hr-227'],
    ['state_bill', 'ocd-bill/13ece823-fa05-42b9-98a2-0b4788a552c8'],
    ['local_matter', 'ma-boston-43547'],
    ['executive_order', '2026-20321'],
    ['scotus_case', '10000001'],
    ['capital_project', 'ma-boston-CCC25057'],
    ['state_order', 'ct-26-3'],
    ['state_court_case', 'ma-10123456'],
  ] as const)('reads a %s back from the link this site gives it', (type, id) => {
    const link = targetHref(type, id)!;
    expect(targetFromLink(link)).toEqual({ type, id });
    expect(targetFromLink(`  https://commonhall.org${link}#votes `)).toEqual({ type, id });
  });

  it('reads the parts of a state bill’s clean address', () => {
    expect(targetFromLink(stateBillHref('MA', '194th', 'HD 72'))).toEqual({
      type: 'state_bill_page',
      state: 'MA',
      session: '194th',
      bill: 'hd-72',
    });
  });

  it.each([
    'https://evil.example/bills/119/hr/227/',
    'javascript:alert(1)',
    '/bills/',
    '/members/W000817/',
    '/states/ma/atlantis/matters/12/',
    '',
  ])('refuses %s', (link) => expect(targetFromLink(link)).toBeNull());

  it('knows whose discussion it is, except for a state bill', () => {
    expect(jurisdictionOf({ type: 'bill', id: '119-hr-1' })).toBe('federal');
    expect(jurisdictionOf({ type: 'local_matter', id: 'ma-boston-43547' })).toBe('ma-boston');
    expect(jurisdictionOf({ type: 'state_order', id: 'ct-26-3' })).toBe('ct');
    expect(jurisdictionOf({ type: 'state_bill', id: 'ocd-bill/x' })).toBeNull();
  });

  it('suggests a short, free address', () => {
    expect(suggestId('Should Boston cap rent increases?')).toBe('boston-cap-rent-increases');
    expect(suggestId('Should Boston cap rent increases?', ['boston-cap-rent-increases'])).toBe(
      'boston-cap-rent-increases-2',
    );
    expect(suggestId('Should Massachusetts exempt baby and young children’s items from the sales tax?')).toBe(
      'massachusetts-exempt-baby-young',
    );
    expect(suggestId('¿Más?')).toBe('mas');
    expect(suggestId('?')).toBe('');
    for (const t of ['x'.repeat(200), 'Should we?', 'A B'])
      expect(suggestId(t)).toMatch(/^([a-z0-9][a-z0-9-]{2,59})?$/);
  });

  it('explains a refused save in plain words', () => {
    expect(saveProblem({ code: '23505', message: 'duplicate key value' })).toMatch(/taken/);
    expect(saveProblem({ code: '42501' })).toMatch(/Sign in/);
  });
});
