/** Which year a screen is about.
 *
 * The calendar does not need it: its arrows walk from December into January.
 * The screens that show a year at a time, and the hand-typed sequence, do.
 */

export interface YearSelectProps {
  year: number;
  years: readonly number[];
  onChange: (y: number) => void;
}

export function YearSelect({ year, years, onChange }: YearSelectProps) {
  return (
    <label>
      <span>Anno</span>
      <select value={year} onChange={(e) => onChange(Number(e.target.value))}>
        {years.map((y) => (
          <option key={y} value={y}>
            {y}
          </option>
        ))}
      </select>
    </label>
  );
}
