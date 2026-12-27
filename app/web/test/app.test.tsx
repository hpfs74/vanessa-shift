import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  DayEntry,
  IsoDate,
  MonthRoster,
  PaySettings,
  PhotoReading,
  SecondRead,
  Profile,
  ShiftCode,
} from '@vanessa/core';
import { EMPTY_PAY_SETTINGS, EMPTY_PROFILE } from '@vanessa/core';

import { App } from '../src/App.js';
import { Calendar, weekHours, weeksOfMonth } from '../src/Calendar.js';
import { DayEditor } from '../src/DayEditor.js';
import type { Api, RemoteShift } from '../src/api.js';

/** jsdom has neither canvas nor createImageBitmap, same as in
 *  `photoImport.test.tsx`: this lets a test enter through the real file
 *  input, the way Vanessa does, without the real resizing. */
vi.mock('../src/image.js', () => ({
  MAX_EDGE: 2576,
  scaleFor: () => 1,
  resize: () => Promise.resolve('AAAA'),
}));

/** Only `roster` and `saveRoster` are worth swapping out from a test: every
 *  other call already has a positional parameter, and giving the roster pair
 *  one too would mean touching the ~15 existing positional call sites. */
interface RosterOverrides {
  roster?: Api['roster'];
  saveRoster?: Api['saveRoster'];
}

function fakeApi(
  initial: RemoteShift[] = [],
  settings: PaySettings = EMPTY_PAY_SETTINGS,
  rosterOverrides: RosterOverrides = {},
) {
  const shifts = new Map(initial.map((s) => [s.date, s]));
  const saved: RemoteShift[] = [];
  const deleted: IsoDate[] = [];
  const bulk: { date: IsoDate; code: ShiftCode }[][] = [];
  // Every month asked for, in call order — the roster loads one month at a
  // time, unlike her own shifts, and this is how the tests below prove it.
  const rosterAsked: number[] = [];
  // Every month whose call has actually resolved (or thrown past the push
  // below) — a signal to poll on that only flips once the microtask chain in
  // `App`'s roster effect has had a chance to run.
  const rosterResolved: number[] = [];
  const rosterSaved: MonthRoster[] = [];
  let current = settings;
  let currentProfile: Profile = EMPTY_PROFILE;
  const api: Api = {
    shifts: async () => [...shifts.values()],
    saveShift: async (s) => {
      saved.push(s);
      shifts.set(s.date, s);
    },
    deleteShift: async (d) => {
      deleted.push(d);
      shifts.delete(d);
    },
    saveShifts: async (entries) => {
      bulk.push([...entries]);
      for (const e of entries) shifts.set(e.date, { date: e.date, code: e.code });
    },
    config: async () => ({ pay: current, profile: currentProfile, quota: { used: 0 } }),
    paySettings: async () => current,
    savePaySettings: async (p) => {
      current = p;
    },
    saveProfile: async (p) => {
      currentProfile = p;
    },
    roster: async (year, month) => {
      rosterAsked.push(month);
      try {
        return rosterOverrides.roster ? await rosterOverrides.roster(year, month) : null;
      } finally {
        rosterResolved.push(month);
      }
    },
    saveRoster: async (r) => {
      rosterSaved.push(r);
      if (rosterOverrides.saveRoster) await rosterOverrides.saveRoster(r);
    },
    readPhoto: async () => {
      throw new Error('not used in these tests');
    },
    readRoster: async () => {
      throw new Error('not used in these tests');
    },
  };
  return { api, saved, deleted, bulk, rosterAsked, rosterResolved, rosterSaved, settings: () => current };
}

/** A fixed "today" so the suite does not depend on the day it runs.
 *  15 January 2026 is an ordinary Thursday: no weekend, no holiday. */
const JAN = '2026-01-15';

/** What the second reading answers for `reading`: her row as call 1 read it,
 *  so the checksum passes, plus the roster's people. */
function secondOf(reading: PhotoReading, roster: MonthRoster): SecondRead {
  return {
    month: reading.month,
    year: reading.year,
    rows: [
      { name: reading.foundName, row: reading.foundRow, codes: reading.days.map((d) => d.code ?? '') },
      ...roster.people.map((p) => ({ name: p.name, row: p.row, codes: [...p.codes] })),
    ],
  };
}

const openDay = async (user: ReturnType<typeof userEvent.setup>, label: RegExp) =>
  user.click(await screen.findByRole('button', { name: label }));

describe('calendar layout', () => {
  it('1 January 2026 is a Thursday: the first three cells are empty', () => {
    expect(weeksOfMonth(2026, 1)[0]!.slice(0, 4)).toEqual([null, null, null, '2026-01-01']);
  });

  it('a month starting on Monday has no leading empty cells', () => {
    expect(weeksOfMonth(2026, 6)[0]![0]).toBe('2026-06-01');
  });

  it('a month starting on Sunday has six of them', () => {
    expect(weeksOfMonth(2026, 2)[0]!.slice(0, 6)).toEqual([null, null, null, null, null, null]);
    expect(weeksOfMonth(2026, 2)[0]![6]).toBe('2026-02-01');
  });

  it('every month holds each of its days exactly once', () => {
    for (let m = 1; m <= 12; m++) {
      const days = weeksOfMonth(2026, m).flat().filter(Boolean);
      expect(new Set(days).size).toBe(days.length);
      expect(days).toHaveLength(new Date(Date.UTC(2026, m, 0)).getUTCDate());
    }
  });

  it('weekly hours sum only the days present', () => {
    const shifts = new Map<IsoDate, DayEntry>([
      ['2026-01-01', { code: 'M' }],
      ['2026-01-02', { code: 'P1' }],
    ]);
    expect(weekHours(weeksOfMonth(2026, 1)[0]!, shifts)).toBe(6 + 8);
    expect(weekHours([null, null, null], shifts)).toBe(0);
  });
});

describe('navigation', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('offers the five sections in the bottom bar', async () => {
    render(<App initialView="calendar" api={fakeApi().api} today={JAN} />);
    const bar = screen.getByRole('navigation', { name: 'Sezioni' });
    for (const label of ['Calendario', 'Carica', 'Scambi', 'Riepilogo', 'Stipendio']) {
      expect(within(bar).getByRole('button', { name: new RegExp(label) })).toBeInTheDocument();
    }
  });

  it('moves between months, and stops before the first one covered', async () => {
    const user = userEvent.setup();
    render(<App initialView="calendar" api={fakeApi().api} today={JAN} />);
    expect(await screen.findByRole('heading', { name: /Gennaio 2026/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mese precedente' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Mese successivo' }));
    expect(screen.getByRole('heading', { name: /Febbraio 2026/ })).toBeInTheDocument();
  });
});

describe('opening on today', () => {
  it('starts on the calendar, on the month you are living in', async () => {
    render(<App initialView="calendar" api={fakeApi().api} today="2026-08-02" />);
    expect(await screen.findByRole('heading', { name: /Agosto 2026/ })).toBeInTheDocument();
    const bar = screen.getByRole('navigation', { name: 'Sezioni' });
    expect(within(bar).getByRole('button', { name: /Calendario/ })).toHaveAttribute(
      'aria-current',
      'true',
    );
  });

  it('picks today out of the grid', async () => {
    render(<App initialView="calendar" api={fakeApi().api} today="2026-08-02" />);
    const cell = await screen.findByRole('button', { name: /^2 Agosto, oggi/ });
    expect(cell.className).toContain('is-today');
    // Exactly one day is today, never two.
    expect(
      screen.getAllByRole('button').filter((b) => b.className.includes('is-today')),
    ).toHaveLength(1);
  });

  it('marks today even when it is a holiday or a weekend', async () => {
    // 15 August 2026 is Ferragosto, and a Saturday.
    render(<App initialView="calendar" api={fakeApi().api} today="2026-08-15" />);
    const cell = await screen.findByRole('button', { name: /^15 Agosto, Ferragosto, oggi/ });
    expect(cell.className).toContain('is-today');
    expect(cell.className).toContain('d-holiday');
  });

  it('opens on the new year by itself once it has begun', async () => {
    render(<App initialView="calendar" api={fakeApi().api} today="2027-01-01" />);
    expect(await screen.findByRole('heading', { name: /Gennaio 2027/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^1 Gennaio.*oggi/ })).toBeInTheDocument();
  });

  it('marks no day as today when looking at another month', async () => {
    const user = userEvent.setup();
    render(<App initialView="calendar" api={fakeApi().api} today="2026-08-02" />);
    await screen.findByRole('heading', { name: /Agosto 2026/ });
    await user.click(screen.getByRole('button', { name: 'Mese successivo' }));
    expect(
      screen.queryAllByRole('button').filter((b) => b.className.includes('is-today')),
    ).toHaveLength(0);
  });
});

describe('day editor', () => {
  it('shows the loaded shift', async () => {
    const { api } = fakeApi([{ date: '2026-01-05', code: 'M1' }]);
    render(<App initialView="calendar" api={api} today={JAN} />);
    const cell = await screen.findByRole('button', { name: /^5 Gennaio, turno M1$/ });
    expect(within(cell).getByText('M1')).toBeInTheDocument();
    expect(within(cell).getByText('07:00-14:00')).toBeInTheDocument();
  });

  it('marks holidays even when they fall on a Saturday', async () => {
    render(<App initialView="calendar" api={fakeApi().api} today={JAN} initialMonth={4} />);
    const cell = await screen.findByRole('button', { name: /^25 Aprile, Liberazione/ });
    expect(cell.className).toContain('d-holiday');
    expect(cell.className).not.toContain('d-saturday');
  });

  it('creates a day', async () => {
    const user = userEvent.setup();
    const { api, saved } = fakeApi();
    render(<App initialView="calendar" api={api} today={JAN} />);

    await openDay(user, /^5 Gennaio, nessun turno$/);
    const sheet = screen.getByRole('dialog');
    await user.click(within(sheet).getByRole('button', { name: /P1/ }));
    await user.click(within(sheet).getByRole('button', { name: 'Salva' }));

    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toMatchObject({ date: '2026-01-05', code: 'P1' });
    expect(await screen.findByRole('button', { name: /^5 Gennaio, turno P1$/ })).toBeInTheDocument();
  });

  it('updates a day, keeping the swap details', async () => {
    const user = userEvent.setup();
    const { api, saved } = fakeApi([
      { date: '2026-01-05', code: 'M', originalCode: 'P', colleague: 'Giulia', swapKind: 'Ho coperto' },
    ]);
    render(<App initialView="calendar" api={api} today={JAN} />);

    await openDay(user, /^5 Gennaio, turno M, scambiato$/);
    const sheet = screen.getByRole('dialog');
    expect(within(sheet).getByLabelText(/Collega/)).toHaveValue('Giulia');
    await user.click(within(sheet).getByRole('button', { name: /P1/ }));
    await user.click(within(sheet).getByRole('button', { name: 'Salva' }));

    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toMatchObject({
      code: 'P1',
      originalCode: 'P',
      colleague: 'Giulia',
      swapKind: 'Ho coperto',
    });
  });

  it('records a swap on a day that had none', async () => {
    const user = userEvent.setup();
    const { api, saved } = fakeApi([{ date: '2026-01-05', code: 'M' }]);
    render(<App initialView="calendar" api={api} today={JAN} />);

    await openDay(user, /^5 Gennaio, turno M$/);
    const sheet = screen.getByRole('dialog');
    await user.click(within(sheet).getByRole('button', { name: /Scambio con una collega/ }));
    await user.selectOptions(within(sheet).getByLabelText(/Turno che avevo in origine/), 'P1');
    await user.type(within(sheet).getByLabelText(/Collega/), 'Anna');
    await user.selectOptions(within(sheet).getByLabelText(/Tipo di scambio/), 'Mi ha coperto');
    await user.click(within(sheet).getByRole('button', { name: 'Salva' }));

    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toMatchObject({
      code: 'M',
      originalCode: 'P1',
      colleague: 'Anna',
      swapKind: 'Mi ha coperto',
    });
  });

  it('shows the hour difference of a swap', async () => {
    const user = userEvent.setup();
    render(<App initialView="calendar" api={fakeApi([{ date: '2026-01-05', code: 'P1', originalCode: 'M' }]).api} today={JAN} />);
    await openDay(user, /^5 Gennaio, turno P1, scambiato$/);
    expect(within(screen.getByRole('dialog')).getByText(/\+2/)).toBeInTheDocument();
  });

  it('deletes a day', async () => {
    const user = userEvent.setup();
    const { api, deleted } = fakeApi([{ date: '2026-01-05', code: 'M' }]);
    render(<App initialView="calendar" api={api} today={JAN} />);

    await openDay(user, /^5 Gennaio, turno M$/);
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancella giorno' }),
    );

    await waitFor(() => expect(deleted).toEqual(['2026-01-05']));
    expect(await screen.findByRole('button', { name: /^5 Gennaio, nessun turno$/ })).toBeInTheDocument();
  });

  it('cannot delete a day that does not exist yet', async () => {
    const user = userEvent.setup();
    render(<App initialView="calendar" api={fakeApi().api} today={JAN} />);
    await openDay(user, /^5 Gennaio, nessun turno$/);
    expect(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancella giorno' }),
    ).toBeDisabled();
  });

  it('rolls the cell back and shows the error when saving fails', async () => {
    const user = userEvent.setup();
    const { api } = fakeApi([{ date: '2026-01-05', code: 'M' }]);
    api.saveShift = async () => {
      throw new Error('rete non raggiungibile');
    };
    render(<App initialView="calendar" api={api} today={JAN} />);

    await openDay(user, /^5 Gennaio, turno M$/);
    const sheet = screen.getByRole('dialog');
    await user.click(within(sheet).getByRole('button', { name: /P1/ }));
    await user.click(within(sheet).getByRole('button', { name: 'Salva' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('rete non raggiungibile');
    expect(await screen.findByRole('button', { name: /^5 Gennaio, turno M$/ })).toBeInTheDocument();
  });

  it('shows the error when the initial load fails', async () => {
    const { api } = fakeApi();
    api.shifts = async () => {
      throw new Error('API non disponibile');
    };
    render(<App initialView="calendar" api={api} today={JAN} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('API non disponibile');
  });
});

describe('per-day hours', () => {
  it('shows the shift hours as a placeholder, not as a value', async () => {
    const user = userEvent.setup();
    render(<App initialView="calendar" api={fakeApi([{ date: '2026-01-05', code: 'M' }]).api} today={JAN} />);
    await openDay(user, /^5 Gennaio, turno M$/);
    const field = within(screen.getByRole('dialog')).getByLabelText(/Ore effettivamente/);
    expect(field).toHaveValue(null);
    expect(field).toHaveAttribute('placeholder', expect.stringContaining('6'));
  });

  it('saves the hours typed for that day', async () => {
    const user = userEvent.setup();
    const { api, saved } = fakeApi([{ date: '2026-01-05', code: 'M' }]);
    render(<App initialView="calendar" api={api} today={JAN} />);

    await openDay(user, /^5 Gennaio, turno M$/);
    const sheet = screen.getByRole('dialog');
    await user.type(within(sheet).getByLabelText(/Ore effettivamente/), '4.5');
    await user.click(within(sheet).getByRole('button', { name: 'Salva' }));

    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toMatchObject({ code: 'M', hoursOverride: 4.5 });
  });

  it('keeps a zero: went in and was sent home is not the same as untouched', async () => {
    const user = userEvent.setup();
    const { api, saved } = fakeApi([{ date: '2026-01-05', code: 'M' }]);
    render(<App initialView="calendar" api={api} today={JAN} />);

    await openDay(user, /^5 Gennaio, turno M$/);
    const sheet = screen.getByRole('dialog');
    await user.type(within(sheet).getByLabelText(/Ore effettivamente/), '0');
    await user.click(within(sheet).getByRole('button', { name: 'Salva' }));

    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]!.hoursOverride).toBe(0);
  });

  it('clearing the field goes back to the shift hours', async () => {
    const user = userEvent.setup();
    const { api, saved } = fakeApi([{ date: '2026-01-05', code: 'M', hoursOverride: 3 }]);
    render(<App initialView="calendar" api={api} today={JAN} />);

    await openDay(user, /^5 Gennaio, turno M, 3 ore$/);
    const sheet = screen.getByRole('dialog');
    await user.clear(within(sheet).getByLabelText(/Ore effettivamente/));
    await user.click(within(sheet).getByRole('button', { name: 'Salva' }));

    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]!.hoursOverride).toBeNull();
  });

  it('refuses hours a day cannot hold', async () => {
    const user = userEvent.setup();
    const { api, saved } = fakeApi([{ date: '2026-01-05', code: 'M' }]);
    render(<App initialView="calendar" api={api} today={JAN} />);

    await openDay(user, /^5 Gennaio, turno M$/);
    const sheet = screen.getByRole('dialog');
    await user.type(within(sheet).getByLabelText(/Ore effettivamente/), '30');
    expect(within(sheet).getByRole('alert')).toHaveTextContent(/fra 0 e 24/);
    expect(within(sheet).getByRole('button', { name: 'Salva' })).toBeDisabled();
    expect(saved).toHaveLength(0);
  });

  it('marks the day in the grid and shows the real hours', async () => {
    render(<App initialView="calendar" api={fakeApi([{ date: '2026-01-05', code: 'M', hoursOverride: 3 }]).api} today={JAN} />);
    const cell = await screen.findByRole('button', { name: /^5 Gennaio, turno M, 3 ore$/ });
    expect(cell.className).toContain('has-override');
    expect(within(cell).getByText('3 ore')).toBeInTheDocument();
  });

  it('counts the override in the week, the month and the summary', async () => {
    const user = userEvent.setup();
    // 5 and 6 January are Monday and Tuesday of the same week; M is 6h each.
    render(
      <App
        initialView="calendar"
        today={JAN}
        api={
          fakeApi([
            { date: '2026-01-05', code: 'M', hoursOverride: 2 },
            { date: '2026-01-06', code: 'M' },
          ]).api
        }
      />,
    );
    const total = await screen.findByText(/giorni lavorati/);
    expect(total).toHaveTextContent('8 ore · 2 giorni lavorati');

    await user.click(
      within(screen.getByRole('navigation', { name: 'Sezioni' })).getByRole('button', {
        name: /Riepilogo/,
      }),
    );
    expect(await screen.findByText(/8 ore/)).toBeInTheDocument();
  });

  it('uses the override for the swap hour difference', async () => {
    const user = userEvent.setup();
    // Rostered M (6h), covered P1 (8h) but actually worked 5.
    render(
      <App
        initialView="calendar"
        today={JAN}
        api={
          fakeApi([
            { date: '2026-01-05', code: 'P1', hoursOverride: 5, originalCode: 'M' },
          ]).api
        }
      />,
    );
    await openDay(user, /^5 Gennaio, turno P1, 5 ore, scambiato$/);
    const hint = within(screen.getByRole('dialog')).getByText(/Differenza ore/);
    expect(hint).toHaveTextContent('-1');
    expect(hint).toHaveTextContent(/meno del previsto/);
  });
});

describe('bulk entry', () => {
  const goToBulk = async (user: ReturnType<typeof userEvent.setup>) =>
    user.click(within(screen.getByRole('navigation', { name: 'Sezioni' })).getByRole('button', { name: /Carica/ }));

  it('saves a whole month from a sequence', async () => {
    const user = userEvent.setup();
    const { api, bulk } = fakeApi();
    render(<App initialView="calendar" api={api} today={JAN} />);
    await goToBulk(user);

    await user.type(screen.getByLabelText(/Sequenza/), 'M M P1 L');
    await user.click(screen.getByRole('button', { name: /Salva 4 giorni/ }));

    await waitFor(() => expect(bulk).toHaveLength(1));
    expect(bulk[0]).toEqual([
      { date: '2026-01-01', code: 'M' },
      { date: '2026-01-02', code: 'M' },
      { date: '2026-01-03', code: 'P1' },
      { date: '2026-01-04', code: 'L' },
    ]);
    expect(await screen.findByRole('status')).toHaveTextContent(/Salvati 4 giorni/);
  });

  it('refuses to save while a code is unrecognised', async () => {
    const user = userEvent.setup();
    const { api, bulk } = fakeApi();
    render(<App initialView="calendar" api={api} today={JAN} />);
    await goToBulk(user);

    await user.type(screen.getByLabelText(/Sequenza/), 'M ZZ P');
    expect(await screen.findByRole('alert')).toHaveTextContent(/ZZ/);
    expect(screen.queryByRole('button', { name: /Salva \d+ giorni/ })).not.toBeInTheDocument();
    expect(bulk).toHaveLength(0);
  });

  it('refuses a sequence longer than the month', async () => {
    const user = userEvent.setup();
    render(<App initialView="calendar" api={fakeApi().api} today={JAN} />);
    await goToBulk(user);

    await user.selectOptions(screen.getByLabelText(/Mese/), '2');
    await user.type(screen.getByLabelText(/Sequenza/), Array(29).fill('M').join(' '));
    expect(await screen.findByRole('alert')).toHaveTextContent(/28 giorni/);
  });

  it('warns before overwriting days that already have a shift', async () => {
    const user = userEvent.setup();
    render(<App initialView="calendar" api={fakeApi([{ date: '2026-01-01', code: 'L' }]).api} today={JAN} />);
    await goToBulk(user);

    await user.type(screen.getByLabelText(/Sequenza/), 'P1 M');
    const table = await screen.findByRole('table');
    expect(within(table).getByText('L')).toBeInTheDocument();
    expect(within(table).getByText('P1')).toBeInTheDocument();
  });
});

describe('swaps view', () => {
  const goToSwaps = async (user: ReturnType<typeof userEvent.setup>) =>
    user.click(within(screen.getByRole('navigation', { name: 'Sezioni' })).getByRole('button', { name: /Scambi/ }));

  it('shows the favour and hour balance per colleague', async () => {
    const user = userEvent.setup();
    render(
      <App
        initialView="calendar"
        today={JAN}
        api={
          fakeApi([
            { date: '2026-01-05', code: 'P1', originalCode: 'M', colleague: 'Giulia', swapKind: 'Ho coperto' },
            { date: '2026-01-12', code: 'M', originalCode: 'M', colleague: 'Giulia', swapKind: 'Ho coperto' },
            { date: '2026-01-19', code: 'M', originalCode: 'P1', colleague: 'Giulia', swapKind: 'Mi ha coperto' },
          ]).api
        }
      />,
    );
    await goToSwaps(user);

    const card = (await screen.findAllByRole('listitem'))[0]!;
    expect(within(card).getByText('Giulia')).toBeInTheDocument();
    expect(within(card).getByText(/\+1 favori/)).toBeInTheDocument();
  });

  it('flags swaps with no colleague attached', async () => {
    const user = userEvent.setup();
    render(
      <App
        initialView="calendar"
        today={JAN}
        api={
          fakeApi([
            { date: '2026-01-05', code: 'M', originalCode: 'P', colleague: 'Anna', swapKind: 'Ho coperto' },
            { date: '2026-01-06', code: 'M', originalCode: 'P', swapKind: 'Ho coperto' },
          ]).api
        }
      />,
    );
    await goToSwaps(user);
    expect(await screen.findByRole('alert')).toHaveTextContent(/1 scambi non hanno il nome/);
  });

  it('says so plainly when there are no swaps', async () => {
    const user = userEvent.setup();
    render(<App initialView="calendar" api={fakeApi([{ date: '2026-01-05', code: 'M' }]).api} today={JAN} />);
    await goToSwaps(user);
    expect(await screen.findByText(/non c'è ancora nessuno scambio/i)).toBeInTheDocument();
  });
});

describe('summary view', () => {
  it('counts shifts per code, worked days and hours', async () => {
    const user = userEvent.setup();
    render(
      <App
        initialView="calendar"
        today={JAN}
        api={
          fakeApi([
            { date: '2026-01-05', code: 'M' },
            { date: '2026-01-06', code: 'M' },
            { date: '2026-01-07', code: 'P1' },
            { date: '2026-01-08', code: 'L' },
          ]).api
        }
      />,
    );
    await user.click(
      within(screen.getByRole('navigation', { name: 'Sezioni' })).getByRole('button', { name: /Riepilogo/ }),
    );

    // 6 + 6 + 8 hours over three worked days; Libero counts for neither.
    expect(await screen.findByText(/20 ore/)).toBeInTheDocument();
    expect(screen.getByText(/3 giorni lavorati/)).toBeInTheDocument();
    const table = screen.getByRole('table');
    const january = within(table).getByRole('row', { name: /^Gen/ });
    expect(within(january).getByText('2')).toBeInTheDocument(); // two M
  });
});

describe('while the data is still loading', () => {
  /** An API whose read never resolves: the app stays in its loading state. */
  function apiThatHangs(): Api {
    const never = () => new Promise<never>(() => {});
    return {
      shifts: never,
      saveShift: never,
      deleteShift: never,
      saveShifts: never,
      config: never,
      paySettings: never,
      savePaySettings: never,
      saveProfile: never,
      roster: never,
      saveRoster: never,
      readPhoto: never,
      readRoster: never,
    };
  }

  it('says it is loading instead of showing a confident zero', async () => {
    const user = userEvent.setup();
    render(<App initialView="calendar" api={apiThatHangs()} today={JAN} />);

    expect(screen.getByText(/Carico i turni/)).toBeInTheDocument();

    // Every view, not just the calendar: a summary reading "0 ore" during the
    // fetch looks like an empty year rather than an unread one.
    for (const tab of [/Riepilogo/, /Scambi/, /Stipendio/, /Carica/]) {
      await user.click(
        within(screen.getByRole('navigation', { name: 'Sezioni' })).getByRole('button', {
          name: tab,
        }),
      );
      expect(screen.getByText(/Carico i turni/), String(tab)).toBeInTheDocument();
      expect(screen.queryByText(/0 giorni lavorati/)).not.toBeInTheDocument();
      expect(screen.queryByText(/Nessuna ora registrata/)).not.toBeInTheDocument();
    }
  });
});

describe('summary charts', () => {
  const goToSummary = async (user: ReturnType<typeof userEvent.setup>) =>
    user.click(
      within(screen.getByRole('navigation', { name: 'Sezioni' })).getByRole('button', {
        name: /Riepilogo/,
      }),
    );

  it('draws hours per shift and days per code', async () => {
    const user = userEvent.setup();
    render(
      <App
        initialView="calendar"
        today={JAN}
        api={
          fakeApi([
            { date: '2026-01-05', code: 'M' }, // 6h
            { date: '2026-01-07', code: 'M' }, // 6h
            { date: '2026-01-08', code: 'P1' }, // 8h
            { date: '2026-01-09', code: 'L' }, // 0h
          ]).api
        }
      />,
    );
    await goToSummary(user);

    const hours = screen.getByRole('img', { name: /^Ore per turno/ });
    expect(hours).toHaveAccessibleName(/M 12 ore, 60%/);
    expect(hours).toHaveAccessibleName(/P1 8 ore, 40%/);
    // Libero is 0 hours: it has no place in an hours chart.
    expect(hours).not.toHaveAccessibleName(/L /);

    const days = screen.getByRole('img', { name: /^Giorni per codice/ });
    expect(days).toHaveAccessibleName(/M 2 giorni/);
    expect(days).toHaveAccessibleName(/L 1 giorni/);
  });

  it('counts the hours actually worked, not the shift nominal ones', async () => {
    const user = userEvent.setup();
    render(
      <App
        initialView="calendar"
        today={JAN}
        api={fakeApi([{ date: '2026-01-05', code: 'P1', hoursOverride: 2 }]).api}
      />,
    );
    await goToSummary(user);
    expect(screen.getByRole('img', { name: /^Ore per turno/ })).toHaveAccessibleName(
      /P1 2 ore/,
    );
  });

  it('says there is nothing to draw on an empty year', async () => {
    const user = userEvent.setup();
    render(<App initialView="calendar" api={fakeApi().api} today={JAN} />);
    await goToSummary(user);
    expect(screen.getByText(/Nessuna ora registrata/)).toBeInTheDocument();
    expect(screen.getByText(/Nessun giorno registrato/)).toBeInTheDocument();
  });
});

describe('pay view', () => {
  const goToPay = async (user: ReturnType<typeof userEvent.setup>) =>
    user.click(within(screen.getByRole('navigation', { name: 'Sezioni' })).getByRole('button', { name: /Stipendio/ }));

  it('with no hourly rate it shows no figures, not even in the total', async () => {
    const user = userEvent.setup();
    render(<App initialView="calendar" api={fakeApi([{ date: '2026-01-05', code: 'M1' }]).api} today={JAN} />);
    await goToPay(user);

    const total = screen.getByRole('row', { name: /Totale/ });
    expect(within(total).getAllByText('–').length).toBeGreaterThanOrEqual(2);
    expect(within(total).queryByText(/€\s*0,00/)).not.toBeInTheDocument();
  });

  it('with the hourly rate filled in it computes the base and saves', async () => {
    const user = userEvent.setup();
    const { api, settings } = fakeApi([{ date: '2026-01-05', code: 'M1' }]);
    render(<App initialView="calendar" api={api} today={JAN} />);
    await goToPay(user);

    await user.type(screen.getByLabelText(/Tariffa oraria/), '10');
    await waitFor(() => expect(settings().hourlyRate).toBe(10));

    const row = screen.getByRole('row', { name: /^Gennaio/ });
    expect(within(row).getByText(/70,00/)).toBeInTheDocument();
    expect(within(row).getAllByText('–').length).toBeGreaterThanOrEqual(2);
  });

  it('clearing a field returns it to empty, not to zero', async () => {
    const user = userEvent.setup();
    const { api, settings } = fakeApi([], { ...EMPTY_PAY_SETTINGS, hourlyRate: 10 });
    render(<App initialView="calendar" api={api} today={JAN} />);
    await goToPay(user);

    await user.clear(screen.getByLabelText(/Tariffa oraria/));
    await waitFor(() => expect(settings().hourlyRate).toBeNull());
  });
});

describe('profilo', () => {
  it('opens from the header and goes back', async () => {
    // The bottom bar stays at five: on 375px a sixth tab drops each one to
    // 62px, and the labels do not fit. The profile is opened twice a year.
    const user = userEvent.setup();
    render(<App initialView="calendar" api={fakeApi().api} today={JAN} />);
    await user.click(await screen.findByRole('button', { name: 'Profilo' }));
    expect(await screen.findByRole('heading', { name: 'Profilo' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Indietro' }));
    expect(screen.queryByRole('heading', { name: 'Profilo' })).not.toBeInTheDocument();
  });

  // Profilo opens from the header, not as a tab: six sections, Oggi included.
  it('leaves the bottom bar at six sections', async () => {
    const user = userEvent.setup();
    render(<App initialView="calendar" api={fakeApi().api} today={JAN} />);
    await user.click(await screen.findByRole('button', { name: 'Profilo' }));
    const bar = screen.getByRole('navigation', { name: 'Sezioni' });
    expect(bar.querySelectorAll('button')).toHaveLength(6);
  });

  it('tapping a tab while the profile is open closes it and switches the view', async () => {
    const user = userEvent.setup();
    render(<App initialView="calendar" api={fakeApi().api} today={JAN} />);
    await user.click(await screen.findByRole('button', { name: 'Profilo' }));
    expect(await screen.findByRole('heading', { name: 'Profilo' })).toBeInTheDocument();

    await user.click(
      within(screen.getByRole('navigation', { name: 'Sezioni' })).getByRole('button', {
        name: /Riepilogo/,
      }),
    );

    expect(screen.queryByRole('heading', { name: 'Profilo' })).not.toBeInTheDocument();
    expect(
      within(screen.getByRole('navigation', { name: 'Sezioni' })).getByRole('button', {
        name: /Riepilogo/,
      }),
    ).toHaveAttribute('aria-current', 'true');
  });
});

describe('esportazione nel calendario', () => {
  it('offers the export on a month with shifts in it', async () => {
    const f = fakeApi([{ date: '2026-01-05', code: 'M' }]);
    render(<App initialView="calendar" api={f.api} today={JAN} />);
    expect(await screen.findByRole('button', { name: 'Esporta nel calendario' })).toBeEnabled();
  });

  it('disables it on a month with nothing to export', async () => {
    // An empty file imports with no error and no effect, which looks exactly
    // like a broken export. Better to say there is nothing to send.
    render(<App initialView="calendar" api={fakeApi().api} today={JAN} />);
    expect(await screen.findByRole('button', { name: 'Esporta nel calendario' })).toBeDisabled();
  });

  it('treats a month of Libero as nothing to export', async () => {
    // `L` has no hours, so it produces no event: a month of Libero and an
    // empty month are the same case.
    const f = fakeApi([{ date: '2026-01-05', code: 'L' }]);
    render(<App initialView="calendar" api={f.api} today={JAN} />);
    expect(await screen.findByRole('button', { name: 'Esporta nel calendario' })).toBeDisabled();
  });

  it('exports the month on screen, not the month it opened on', async () => {
    // The button calls esportaMese(YEAR, month, entries) with the month held
    // in state, not the month the app started on. If that ever regresses to
    // a literal, the file downloaded here would be named for January instead
    // of the February the user actually navigated to and is looking at.
    const user = userEvent.setup();
    // jsdom has neither object URLs nor a real download, so both are
    // stubbed — the same gap esportaTurni.test.ts works around.
    if (typeof URL.createObjectURL !== 'function') {
      URL.createObjectURL = () => '';
      URL.revokeObjectURL = () => {};
    }
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:finto');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    // Real document.createElement, just with every <a> it makes recorded, so
    // the anchor esportaMese builds is inspectable without disturbing what
    // React itself creates while rendering.
    const originalCreateElement = document.createElement.bind(document);
    const anchors: HTMLAnchorElement[] = [];
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      const el = originalCreateElement(tag);
      if (tag === 'a') anchors.push(el as HTMLAnchorElement);
      return el;
    });

    const f = fakeApi([{ date: '2026-02-10', code: 'M' }]);
    render(<App initialView="calendar" api={f.api} today={JAN} />);
    await user.click(await screen.findByRole('button', { name: 'Mese successivo' }));
    await user.click(await screen.findByRole('button', { name: 'Esporta nel calendario' }));

    expect(anchors).toHaveLength(1);
    expect(anchors[0]!.download).toBe('turni-2026-02.ics');

    vi.restoreAllMocks();
  });
});

describe('Calendar and who is in with her', () => {
  const roster: MonthRoster = {
    year: 2026,
    month: 9,
    people: [
      { name: 'Giulia', row: 3, codes: ['P', ...Array(29).fill('')] },
      { name: 'Marta', row: 4, codes: ['P1', ...Array(29).fill('')] },
      { name: 'Anna', row: 5, codes: ['M', ...Array(29).fill('')] },
    ],
  };
  const shifts = new Map<IsoDate, DayEntry>([['2026-09-01', { code: 'P', hoursOverride: null }]]);

  it('counts only the ones who share her hours', () => {
    render(<Calendar year={2026} month={9} shifts={shifts} roster={roster} selected={null} onPick={() => {}} />);
    // Anna's M (07:00-13:00) hands off to P at 13:00, so she does not count:
    // only Giulia and Marta actually overlap with the P shift.
    const cell = screen.getByRole('button', { name: /^1 Settembre.*2 colleghi con te/ });
    expect(cell.querySelector('.mates')).toHaveTextContent('2');
  });

  it('says it in the label too, in the singular when it is one', () => {
    const one = { ...roster, people: [roster.people[0]!] };
    render(<Calendar year={2026} month={9} shifts={shifts} roster={one} selected={null} onPick={() => {}} />);
    expect(screen.getByRole('button', { name: /^1 Settembre.*1 collega con te/ })).toBeInTheDocument();
  });

  it('says nothing at all when nobody overlaps', () => {
    render(
      <Calendar
        year={2026}
        month={9}
        shifts={shifts}
        roster={{ ...roster, people: [roster.people[2]!] }}
        selected={null}
        onPick={() => {}}
      />,
    );
    const cell = screen.getByRole('button', { name: /^1 Settembre/ });
    // Neither the plural nor the singular phrase, and no visible badge.
    expect(cell).not.toHaveAccessibleName(/\d+ colleg/);
    expect(cell.querySelector('.mates')).toBeNull();
  });

  it('works exactly as before with no roster at all', () => {
    render(<Calendar year={2026} month={9} shifts={shifts} selected={null} onPick={() => {}} />);
    const cell = screen.getByRole('button', { name: /^1 Settembre/ });
    expect(cell).not.toHaveAccessibleName(/\d+ colleg/);
    expect(cell.querySelector('.mates')).toBeNull();
  });
});

describe('the day sheet lists who is in', () => {
  const mates = [
    { name: 'Giulia', row: 3, code: 'P', withYou: true },
    { name: 'Anna', row: 5, code: 'M', withYou: false },
  ];

  it('splits them, and marks neither as editable', () => {
    render(
      <DayEditor
        date="2026-09-01"
        shift={null}
        colleagues={[]}
        mates={mates}
        onSave={() => {}}
        onDelete={() => {}}
        onClose={() => {}}
      />,
    );
    expect(screen.getByText('Con te')).toBeInTheDocument();
    expect(screen.getByText('Quel giorno')).toBeInTheDocument();
    expect(screen.getByText('Giulia')).toBeInTheDocument();
    // Nothing in the block is an input: the roster is read-only.
    expect(screen.getByText('Giulia').closest('input')).toBeNull();
  });

  it('says nothing when nobody is in', () => {
    render(
      <DayEditor
        date="2026-09-01"
        shift={null}
        colleagues={[]}
        mates={[]}
        onSave={() => {}}
        onDelete={() => {}}
        onClose={() => {}}
      />,
    );
    expect(screen.queryByText('Con te')).not.toBeInTheDocument();
    expect(screen.queryByText('Quel giorno')).not.toBeInTheDocument();
  });

  it('shows only "Con te" when everyone present overlaps her hours', () => {
    render(
      <DayEditor
        date="2026-09-01"
        shift={null}
        colleagues={[]}
        mates={[mates[0]!]}
        onSave={() => {}}
        onDelete={() => {}}
        onClose={() => {}}
      />,
    );
    expect(screen.getByText('Con te')).toBeInTheDocument();
    expect(screen.queryByText('Quel giorno')).not.toBeInTheDocument();
  });

  // Two rows can carry the same name — two people, not one — so a key built
  // from the name alone would collide and confuse React's reconciliation.
  it('keeps the two apart even when they share a name', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const sameName = [
      { name: 'Giulia', row: 3, code: 'P', withYou: true },
      { name: 'Giulia', row: 7, code: 'M', withYou: false },
    ];
    render(
      <DayEditor
        date="2026-09-01"
        shift={null}
        colleagues={[]}
        mates={sameName}
        onSave={() => {}}
        onDelete={() => {}}
        onClose={() => {}}
      />,
    );
    expect(screen.getAllByText('Giulia')).toHaveLength(2);
    const warned = errorSpy.mock.calls.flat().join(' ');
    expect(warned).not.toMatch(/same key/);
    errorSpy.mockRestore();
  });
});

describe('App and the roster', () => {
  it('asks for the roster of the month it is showing, one month at a time', async () => {
    const { api, rosterAsked } = fakeApi();
    render(<App initialView="calendar" api={api} initialMonth={9} today="2026-09-01" />);
    await screen.findByRole('button', { name: /^1 Settembre/ });
    expect(rosterAsked).toEqual([9]);
  });

  it('asks again when the month changes', async () => {
    const { api, rosterAsked } = fakeApi();
    render(<App initialView="calendar" api={api} initialMonth={9} today="2026-09-01" />);
    await screen.findByRole('button', { name: /^1 Settembre/ });
    await userEvent.click(screen.getByRole('button', { name: 'Mese successivo' }));
    await waitFor(() => expect(rosterAsked).toEqual([9, 10]));
  });

  // A roster that will not load is not a reason to lose the calendar: her own
  // shifts, hours and pay stay correct without it.
  it('still shows the month when the roster call fails', async () => {
    const { api } = fakeApi([], EMPTY_PAY_SETTINGS, {
      roster: async () => {
        throw new Error('giù');
      },
    });
    render(<App initialView="calendar" api={api} initialMonth={9} today="2026-09-01" />);
    expect(await screen.findByRole('button', { name: /^1 Settembre/ })).toBeInTheDocument();
  });

  // Month changes can race: flicking from September to October must not let
  // a slow September answer arrive after October's and repaint the wrong
  // month's people. The `alive` guard in App's roster effect is what this
  // proves.
  it('ignores a stale roster response from a month she has already left', async () => {
    const resolvers = new Map<number, (r: MonthRoster | null) => void>();
    const { api, rosterAsked, rosterResolved } = fakeApi(
      [{ date: '2026-10-01', code: 'P' }],
      EMPTY_PAY_SETTINGS,
      {
        roster: (_y, m) =>
          new Promise<MonthRoster | null>((resolve) => {
            resolvers.set(m, resolve);
          }),
      },
    );
    render(<App initialView="calendar" api={api} initialMonth={9} today="2026-09-01" />);
    await screen.findByRole('button', { name: /^1 Settembre/ });

    await userEvent.click(screen.getByRole('button', { name: 'Mese successivo' }));
    await waitFor(() => expect(rosterAsked).toEqual([9, 10]));

    // October's roster answers first, and Giulia's P overlaps Vanessa's own P.
    const october: MonthRoster = {
      year: 2026,
      month: 10,
      people: [{ name: 'Giulia', row: 3, codes: ['P', ...Array<string>(30).fill('')] }],
    };
    resolvers.get(10)!(october);
    await waitFor(() => expect(rosterResolved).toContain(10));
    expect(screen.getByRole('button', { name: /^1 Ottobre/ })).toHaveAccessibleName(
      /collega con te/,
    );

    // September's slow answer lands after: it must not overwrite what is now
    // on screen.
    resolvers.get(9)!(null);
    await waitFor(() => expect(rosterResolved).toContain(9));
    expect(screen.getByRole('button', { name: /^1 Ottobre/ })).toHaveAccessibleName(
      /collega con te/,
    );
  });
});

describe('saving a roster from a different month than the one on screen', () => {
  // A photo's month can be read differently than the month she happens to be
  // looking at — the "Mese" selector on the import screen exists for exactly
  // that. `App.saveRoster`'s `r.month === month` guard is the only thing
  // standing between a save like that and repainting whatever calendar is
  // currently open with somebody else's month.
  it('does not let it overwrite the month she is currently viewing', async () => {
    const user = userEvent.setup();
    const shifts = new Map<IsoDate, RemoteShift>([['2026-10-01', { date: '2026-10-01', code: 'P' }]]);
    const savedRosters: MonthRoster[] = [];

    const octoberRoster: MonthRoster = {
      year: 2026,
      month: 10,
      people: [{ name: 'Giulia', row: 3, codes: ['P', ...Array<string>(30).fill('')] }],
    };
    const septemberReading: PhotoReading = {
      month: 9,
      year: 2026,
      found: true,
      foundName: 'Vanessa',
      foundRow: 5,
      days: Array.from({ length: 30 }, (_, i) => ({
        day: i + 1,
        code: i === 0 ? ('M' as ShiftCode) : null,
        confident: true,
      })),
    };
    const septemberRoster: MonthRoster = {
      year: 2026,
      month: 9,
      people: [{ name: 'Marta', row: 2, codes: ['M', ...Array<string>(29).fill('')] }],
    };

    const api: Api = {
      shifts: async () => [...shifts.values()],
      saveShift: async () => {},
      deleteShift: async () => {},
      saveShifts: async (entries) => {
        for (const e of entries) shifts.set(e.date, { date: e.date, code: e.code });
      },
      config: async () => ({ pay: EMPTY_PAY_SETTINGS, profile: EMPTY_PROFILE, quota: { used: 0 } }),
      paySettings: async () => EMPTY_PAY_SETTINGS,
      savePaySettings: async () => {},
      saveProfile: async () => {},
      roster: async (_y, m) => (m === 10 ? octoberRoster : null),
      saveRoster: async (r) => {
        savedRosters.push(r);
      },
      readPhoto: async () => ({
        reading: septemberReading,
        roster: { year: 2026, month: 9, people: [] },
      }),
      readRoster: async () => secondOf(septemberReading, septemberRoster),
    };

    render(<App initialView="calendar" api={api} initialMonth={10} today="2026-10-01" />);

    // October's own roster is already on screen: Giulia's P overlaps her P.
    expect(await screen.findByRole('button', { name: /^1 Ottobre/ })).toHaveAccessibleName(
      /collega con te/,
    );

    const nav = () => within(screen.getByRole('navigation', { name: 'Sezioni' }));
    await user.click(nav().getByRole('button', { name: /Carica/ }));
    await user.upload(
      screen.getByLabelText(/Leggi da una foto/i),
      new File(['finta'], 'foglio.jpeg', { type: 'image/jpeg' }),
    );
    // The roster arrives with the second reading, a moment after her row.
    await screen.findByText(/lette 1 persone/i);
    await user.click(await screen.findByRole('button', { name: /^Salva \d+ giorni$/ }));
    await waitFor(() => expect(savedRosters).toEqual([septemberRoster]));

    await user.click(nav().getByRole('button', { name: /Calendario/ }));
    // She is still looking at October: Marta's September roster must not
    // have replaced Giulia's.
    expect(await screen.findByRole('button', { name: /^1 Ottobre/ })).toHaveAccessibleName(
      /collega con te/,
    );
  });

  // The other half of the same guard: a save for the month she IS looking at
  // must reach the calendar at once. `api.roster()` below never answers with
  // anything but null, so nothing except the in-memory `setRoster(r)` in
  // `saveRoster` could be the source of the badge this test looks for — a
  // refetch supplying it instead would be a false pass.
  it('shows a same-month import in the calendar right away', async () => {
    const user = userEvent.setup();
    const shifts = new Map<IsoDate, RemoteShift>([['2026-09-01', { date: '2026-09-01', code: 'P' }]]);
    const savedRosters: MonthRoster[] = [];

    const septemberReading: PhotoReading = {
      month: 9,
      year: 2026,
      found: true,
      foundName: 'Vanessa',
      foundRow: 5,
      days: Array.from({ length: 30 }, (_, i) => ({
        day: i + 1,
        code: i === 0 ? ('P' as ShiftCode) : null,
        confident: true,
      })),
    };
    const septemberRoster: MonthRoster = {
      year: 2026,
      month: 9,
      people: [{ name: 'Giulia', row: 3, codes: ['P', ...Array<string>(29).fill('')] }],
    };

    const api: Api = {
      shifts: async () => [...shifts.values()],
      saveShift: async () => {},
      deleteShift: async () => {},
      saveShifts: async (entries) => {
        for (const e of entries) shifts.set(e.date, { date: e.date, code: e.code });
      },
      config: async () => ({ pay: EMPTY_PAY_SETTINGS, profile: EMPTY_PROFILE, quota: { used: 0 } }),
      paySettings: async () => EMPTY_PAY_SETTINGS,
      savePaySettings: async () => {},
      saveProfile: async () => {},
      roster: async () => null,
      saveRoster: async (r) => {
        savedRosters.push(r);
      },
      readPhoto: async () => ({
        reading: septemberReading,
        roster: { year: 2026, month: 9, people: [] },
      }),
      readRoster: async () => secondOf(septemberReading, septemberRoster),
    };

    render(<App initialView="calendar" api={api} initialMonth={9} today="2026-09-01" />);

    // Nothing loaded yet: no badge.
    expect(await screen.findByRole('button', { name: /^1 Settembre/ })).not.toHaveAccessibleName(
      /collega/,
    );

    const nav = () => within(screen.getByRole('navigation', { name: 'Sezioni' }));
    await user.click(nav().getByRole('button', { name: /Carica/ }));
    await user.upload(
      screen.getByLabelText(/Leggi da una foto/i),
      new File(['finta'], 'foglio.jpeg', { type: 'image/jpeg' }),
    );
    // The roster arrives with the second reading, a moment after her row.
    await screen.findByText(/lette 1 persone/i);
    await user.click(await screen.findByRole('button', { name: /^Salva \d+ giorni$/ }));
    await waitFor(() => expect(savedRosters).toEqual([septemberRoster]));

    await user.click(nav().getByRole('button', { name: /Calendario/ }));
    expect(await screen.findByRole('button', { name: /^1 Settembre/ })).toHaveAccessibleName(
      /collega con te/,
    );
  });
});

describe('the first screen', () => {
  it('opens on Oggi, with the five days, and Oggi first in the tab bar', async () => {
    const { api } = fakeApi([{ date: '2026-01-15', code: 'M' }]);
    render(<App api={api} today={JAN} />);
    expect(await screen.findByRole('heading', { name: 'Ciao Vanessa' })).toBeInTheDocument();
    expect(screen.getByRole('article', { name: 'Oggi, giovedì 15 gennaio' })).toBeInTheDocument();
    const tabs = within(screen.getByRole('navigation', { name: 'Sezioni' })).getAllByRole('button');
    expect(tabs[0]).toHaveTextContent('Oggi');
    expect(tabs[0]).toHaveAttribute('aria-current', 'true');
  });
});

describe('across the new year', () => {
  const DEC = '2026-12-28';
  const goTo = async (user: ReturnType<typeof userEvent.setup>, name: RegExp) =>
    user.click(
      within(screen.getByRole('navigation', { name: 'Sezioni' })).getByRole('button', { name }),
    );

  /** Like the real API: answers only the range asked, and refuses more than
   *  a year in one call. */
  function rangedApi(initial: RemoteShift[], overrides: RosterOverrides = {}) {
    const f = fakeApi(initial, EMPTY_PAY_SETTINGS, overrides);
    const all = f.api.shifts;
    f.api.shifts = async (from, to) => {
      if (from.slice(0, 4) !== to.slice(0, 4)) throw new Error('intervallo troppo ampio');
      return (await all(from, to)).filter((s) => s.date >= from && s.date <= to);
    };
    return f;
  }

  it('the arrows go from December to January and back', async () => {
    const user = userEvent.setup();
    const asked: [number, number][] = [];
    const { api } = rangedApi([{ date: '2027-01-04', code: 'P1' }], {
      roster: async (y, m) => {
        asked.push([y, m]);
        return null;
      },
    });
    render(<App initialView="calendar" api={api} today={DEC} />);
    await screen.findByRole('heading', { name: 'Dicembre 2026' });

    await user.click(screen.getByRole('button', { name: 'Mese successivo' }));
    expect(screen.getByRole('heading', { name: 'Gennaio 2027' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^4 Gennaio, turno P1/ })).toBeInTheDocument();
    await waitFor(() => expect(asked).toEqual([[2026, 12], [2027, 1]]));

    await user.click(screen.getByRole('button', { name: 'Mese precedente' }));
    expect(screen.getByRole('heading', { name: 'Dicembre 2026' })).toBeInTheDocument();
  });

  it('stops at the December of next year', async () => {
    render(<App initialView="calendar" api={fakeApi().api} today="2025-12-31" initialMonth={12} />);
    await screen.findByRole('heading', { name: 'Dicembre 2026' });
    expect(screen.getByRole('button', { name: 'Mese successivo' })).toBeDisabled();
  });

  it('Oggi shows a January shift while it is still December', async () => {
    const { api } = rangedApi([{ date: '2027-01-01', code: 'M' }]);
    render(<App api={api} today={DEC} />);
    const card = within(await screen.findByRole('article', { name: 'venerdì 1 gennaio' }));
    expect(card.getByText('M')).toBeInTheDocument();
  });

  it('codes typed by hand go to the year she picked', async () => {
    const user = userEvent.setup();
    const { api, bulk } = rangedApi([]);
    render(<App initialView="bulk" api={api} today={DEC} />);
    await user.selectOptions(await screen.findByLabelText('Anno'), '2027');
    await user.selectOptions(screen.getByLabelText('Mese'), '1');
    await user.type(screen.getByLabelText(/Sequenza/), 'M P');
    await user.click(screen.getByRole('button', { name: /Salva 2 giorni/ }));
    await waitFor(() =>
      expect(bulk).toEqual([
        [
          { date: '2027-01-01', code: 'M' },
          { date: '2027-01-02', code: 'P' },
        ],
      ]),
    );
    expect(await screen.findByRole('status')).toHaveTextContent('Salvati 2 giorni di Gennaio 2027');
  });

  it('the summary and the pay simulation can change year', async () => {
    const user = userEvent.setup();
    const { api } = rangedApi([
      { date: '2026-12-01', code: 'M' },
      { date: '2027-01-04', code: 'P1' },
    ]);
    render(<App initialView="summary" api={api} today={DEC} />);
    await screen.findByRole('heading', { name: 'Riepilogo 2026' });
    await user.selectOptions(screen.getByLabelText('Anno'), '2027');
    expect(screen.getByRole('heading', { name: 'Riepilogo 2027' })).toBeInTheDocument();
    expect(screen.getByText('8 ore')).toBeInTheDocument();

    await goTo(user, /Stipendio/);
    expect(screen.getByRole('heading', { name: 'Simulazione 2027' })).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('Anno'), '2026');
    expect(screen.getByRole('heading', { name: 'Simulazione 2026' })).toBeInTheDocument();
  });

  it("a roster for the same month of next year does not replace the one on screen", async () => {
    const user = userEvent.setup();
    const reading: PhotoReading = {
      month: 12,
      year: 2027,
      found: true,
      foundName: 'Vanessa',
      foundRow: 1,
      days: Array.from({ length: 31 }, (_, i) => ({ day: i + 1, code: 'M', confident: true })),
    };
    const roster = (year: number, name: string): MonthRoster => ({
      year,
      month: 12,
      people: [{ name, row: 2, codes: Array<string>(31).fill('M') }],
    });
    const f = rangedApi([{ date: '2026-12-01', code: 'M' }], {
      roster: async (y) => roster(y, 'Anna'),
    });
    f.api.readPhoto = async () => ({ reading, roster: { ...roster(2027, 'Sara'), people: [] } });
    f.api.readRoster = async () => secondOf(reading, roster(2027, 'Sara'));
    render(<App initialView="bulk" api={f.api} today={DEC} />);
    await user.upload(
      await screen.findByLabelText(/Leggi da una foto/i),
      new File(['finta'], 'foglio.jpeg', { type: 'image/jpeg' }),
    );
    await screen.findByRole('button', { name: /lette 1 persone/ });
    await user.click(screen.getByRole('button', { name: /Salva 31 giorni/ }));
    await waitFor(() => expect(f.rosterSaved).toHaveLength(1));
    await goTo(user, /Calendario/);
    expect(await screen.findByRole('button', { name: /^1 Dicembre/ })).toHaveAccessibleName(
      /1 collega con te/,
    );
  });
});
