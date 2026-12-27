/** Mobile first: bottom navigation, thumb-sized targets, bottom sheets.
 *  Visible text stays in Italian: Vanessa reads it. */

import { useCallback, useEffect, useMemo, useState } from 'react';

import type { DayEntry, DayRecord, IsoDate, MonthRoster, PaySettings, ShiftCode } from '@vanessa/core';
import {
  EMPTY_PAY_SETTINGS,
  MONTH_NAMES,
  contaTurniEsportabili,
  knownColleagues,
  parseIso,
  rosterOnDay,
  today as realToday,
} from '@vanessa/core';

import { BulkEntry } from './BulkEntry.js';
import { Calendar } from './Calendar.js';
import { DayEditor } from './DayEditor.js';
import { Pay } from './Pay.js';
import { Oggi } from './Oggi.js';
import { Profilo } from './Profilo.js';
import { Summary } from './Summary.js';
import { Swaps } from './Swaps.js';
import { YearSelect } from './YearSelect.js';
import { api as realApi, type Api, type RemoteShift } from './api.js';
import { esportaMese } from './esportaTurni.js';

/** The year the app was born in: nothing was ever stored before it. */
const FIRST_YEAR = 2026;

/** Every year from the first to the one after today's: January's sheet
 *  arrives in December, and the past stays readable. */
function coveredYears(today: IsoDate): number[] {
  const last = Math.max(FIRST_YEAR, parseIso(today).year + 1);
  return Array.from({ length: last - FIRST_YEAR + 1 }, (_, i) => FIRST_YEAR + i);
}

type View = 'oggi' | 'calendar' | 'bulk' | 'swaps' | 'summary' | 'pay';

const VIEWS: { id: View; label: string; icon: string }[] = [
  { id: 'oggi', label: 'Oggi', icon: '◉' },
  { id: 'calendar', label: 'Calendario', icon: '▦' },
  { id: 'bulk', label: 'Carica', icon: '⇥' },
  { id: 'swaps', label: 'Scambi', icon: '⇄' },
  { id: 'summary', label: 'Riepilogo', icon: '≡' },
  { id: 'pay', label: 'Stipendio', icon: '€' },
];

export interface AppProps {
  api?: Api;
  initialMonth?: number;
  initialView?: View;
  /** Injected so tests do not depend on the day they are run. */
  today?: IsoDate;
}

export function App({
  api = realApi,
  initialMonth,
  // The next five days, not the month: that is the question she opens the
  // app with.
  initialView = 'oggi',
  today = realToday(),
}: AppProps) {
  // Open on the month you are living in.
  const todayParts = parseIso(today);
  const years = useMemo(() => coveredYears(today), [today]);
  const lastYear = years[years.length - 1]!;
  const [year, setYear] = useState(Math.max(FIRST_YEAR, todayParts.year));
  const [month, setMonth] = useState(initialMonth ?? todayParts.month);
  /** One month back or forward, across new year. */
  const stepMonth = (by: 1 | -1) => {
    const next = month + by;
    if (next < 1) {
      setYear(year - 1);
      setMonth(12);
    } else if (next > 12) {
      setYear(year + 1);
      setMonth(1);
    } else {
      setMonth(next);
    }
  };
  const [view, setView] = useState<View>(initialView);
  const [days, setDays] = useState<Map<IsoDate, RemoteShift>>(new Map());
  const [roster, setRoster] = useState<MonthRoster | null>(null);
  const [settings, setSettings] = useState<PaySettings>(EMPTY_PAY_SETTINGS);
  const [editing, setEditing] = useState<IsoDate | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [profilo, setProfilo] = useState(false);

  const reload = useCallback(async () => {
    // One call per year: the API refuses a wider range. All of them, not just
    // the year on screen: Oggi looks past new year, a photo can be of either
    // year, and a favour owed in December is still owed in January.
    const [perYear, p] = await Promise.all([
      Promise.all(years.map((y) => api.shifts(`${y}-01-01`, `${y}-12-31`))),
      api.paySettings(),
    ]);
    setDays(new Map(perYear.flat().map((x) => [x.date, x])));
    setSettings(p);
  }, [api, years]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    reload()
      .then(() => alive && setError(null))
      .catch((e: Error) => alive && setError(e.message))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [reload]);

  // One month at a time, unlike her own shifts which load by the whole
  // year: twelve months of grid is a large payload for something only ever
  // looked at one month at a time. `alive` keeps a slow answer for a month
  // she has since left from landing after the one she is now looking at.
  useEffect(() => {
    let alive = true;
    api
      .roster(year, month)
      .then((r) => alive && setRoster(r))
      // A roster that will not load is not a reason to lose the calendar:
      // her own shifts, hours and pay are unaffected by it.
      .catch(() => alive && setRoster(null));
    return () => {
      alive = false;
    };
  }, [api, year, month]);

  // The views want the day as stored, not just its code: the hour override
  // has to reach the calendar, the summary and the pay simulation alike.
  const entries = useMemo(() => {
    const m = new Map<IsoDate, DayEntry>();
    for (const [date, s] of days) {
      m.set(date, { code: s.code, hoursOverride: s.hoursOverride ?? null });
    }
    return m;
  }, [days]);

  // Libero produces no event, so a month of Libero and an empty month are the
  // same case: nothing to send.
  const daEsportare = useMemo(
    () => contaTurniEsportabili(year, month, entries),
    [year, month, entries],
  );

  /** The bulk screen only ever sets codes, so it compares codes. */
  const codes = useMemo(() => {
    const m = new Map<IsoDate, ShiftCode>();
    for (const [date, s] of days) m.set(date, s.code);
    return m;
  }, [days]);

  const records = useMemo<DayRecord[]>(() => [...days.values()], [days]);
  const colleagues = useMemo(() => knownColleagues(records), [records]);

  /** Optimistic: the cell changes at once, and rolls back if the network says no. */
  const saveDay = useCallback(
    async (shift: RemoteShift) => {
      const previous = days.get(shift.date) ?? null;
      setDays((m) => new Map(m).set(shift.date, shift));
      setEditing(null);
      try {
        await api.saveShift(shift);
        setError(null);
      } catch (e) {
        setDays((m) => {
          const next = new Map(m);
          if (previous) next.set(shift.date, previous);
          else next.delete(shift.date);
          return next;
        });
        setError((e as Error).message);
      }
    },
    [api, days],
  );

  const deleteDay = useCallback(
    async (date: IsoDate) => {
      const previous = days.get(date) ?? null;
      setDays((m) => {
        const next = new Map(m);
        next.delete(date);
        return next;
      });
      setEditing(null);
      try {
        await api.deleteShift(date);
        setError(null);
      } catch (e) {
        setDays((m) => (previous ? new Map(m).set(date, previous) : m));
        setError((e as Error).message);
      }
    },
    [api, days],
  );

  const saveBulk = useCallback(
    async (entries: readonly { date: IsoDate; code: ShiftCode }[]) => {
      try {
        await api.saveShifts(entries);
        await reload();
        setError(null);
      } catch (e) {
        setError((e as Error).message);
        throw e;
      }
    },
    [api, reload],
  );

  const changeSettings = useCallback(
    (p: PaySettings) => {
      setSettings(p);
      api.savePaySettings(p).catch((e: Error) => setError(e.message));
    },
    [api],
  );

  /** Saves, and — only when the saved month is the one on screen — updates
   *  the roster in hand directly instead of waiting for the effect above to
   *  re-fire, so an import shows up in the calendar at once. */
  const saveRoster = useCallback(
    async (r: MonthRoster) => {
      await api.saveRoster(r);
      if (r.year === year && r.month === month) setRoster(r);
    },
    [api, year, month],
  );

  return (
    <div className="app">
      <header>
        <h1>Turni di Vanessa</h1>
        <button
          type="button"
          className="profilo-apri"
          aria-label="Profilo"
          onClick={() => setProfilo(true)}
        >
          ☺
        </button>
      </header>

      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}

      {profilo && <Profilo api={api} onClose={() => setProfilo(false)} />}

      {!profilo && (
        <main>
          {/* Finche' i dati non sono arrivati nessuna vista puo' dire la verita':
              un riepilogo a zero durante il caricamento sembra un anno vuoto,
              non un anno non ancora letto. Vale per tutte le viste, non solo
              per il calendario. */}
          {loading && <p className="waiting">Carico i turni…</p>}

          {!loading && view === 'oggi' && (
            <Oggi today={today} days={days} api={api} />
          )}

          {!loading && view === 'calendar' && (
            <>
              <div className="month-nav">
                <button
                  type="button"
                  aria-label="Mese precedente"
                  disabled={year === FIRST_YEAR && month === 1}
                  onClick={() => stepMonth(-1)}
                >
                  ‹
                </button>
                <h2>
                  {MONTH_NAMES[month - 1]} {year}
                </h2>
                <button
                  type="button"
                  aria-label="Mese successivo"
                  disabled={year === lastYear && month === 12}
                  onClick={() => stepMonth(1)}
                >
                  ›
                </button>
              </div>

              <button
                type="button"
                className="esporta"
                disabled={daEsportare === 0}
                onClick={() => esportaMese(year, month, entries)}
              >
                Esporta nel calendario
              </button>

              <Calendar
                year={year}
                month={month}
                shifts={entries}
                swapped={new Set(records.filter((r) => r.originalCode).map((r) => r.date))}
                today={today}
                roster={roster}
                selected={editing}
                onPick={setEditing}
              />
            </>
          )}

          {!loading && view === 'bulk' && (
            <BulkEntry
              year={year}
              years={years}
              onYearChange={setYear}
              month={month}
              onMonthChange={setMonth}
              existing={codes}
              onSave={saveBulk}
              onReadPhoto={api.readPhoto}
              onReadRoster={api.readRoster}
              onSaveRoster={saveRoster}
            />
          )}

          {!loading && view === 'swaps' && <Swaps days={records} />}
          {!loading && (view === 'summary' || view === 'pay') && (
            <YearSelect year={year} years={years} onChange={setYear} />
          )}
          {!loading && view === 'summary' && <Summary year={year} shifts={entries} />}
          {!loading && view === 'pay' && (
            <Pay year={year} shifts={entries} settings={settings} onChange={changeSettings} />
          )}
        </main>
      )}

      {editing && (
        <DayEditor
          date={editing}
          shift={days.get(editing) ?? null}
          colleagues={colleagues}
          mates={rosterOnDay(roster, editing, days.get(editing)?.code ?? '')}
          onSave={(s) => void saveDay(s)}
          onDelete={() => void deleteDay(editing)}
          onClose={() => setEditing(null)}
        />
      )}

      <nav className="tabbar" aria-label="Sezioni">
        {VIEWS.map((v) => (
          <button
            key={v.id}
            type="button"
            aria-current={view === v.id}
            onClick={() => {
              setProfilo(false);
              setView(v.id);
              setEditing(null);
            }}
          >
            <span aria-hidden="true">{v.icon}</span>
            {v.label}
          </button>
        ))}
      </nav>
    </div>
  );
}
