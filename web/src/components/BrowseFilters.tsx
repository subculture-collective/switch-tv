// The filters above browse cards, shared by the browse page and a category's live tab: language,
// tag and mature streams. The options are those of the channels on offer.

import { type Filters, filterOptions } from "../browse.ts";
import { getMature } from "../preferences.ts";

interface Props {
  /** The channels before filtering, which the options come from. */
  channels: { tags?: string[]; language?: string }[];
  filters: Filters;
  onChange: (next: Filters) => void;
}

export function BrowseFilters({ channels, filters, onChange }: Props) {
  const { languages, tags } = filterOptions(channels, filters);
  // A viewer who chose to hide mature streams has none to filter, so the preference wins.
  const hidesMature = getMature() === "hide";
  return (
    <fieldset className="browse-filters" aria-label="Filters">
      <label className="browse-sort">
        Language{" "}
        <select
          value={filters.lang}
          onChange={(event) => onChange({ ...filters, lang: event.target.value })}
        >
          <option value="">Any</option>
          {languages.map((code) => (
            <option key={code} value={code}>
              {code}
            </option>
          ))}
        </select>
      </label>
      <label className="browse-sort">
        Tag{" "}
        <select
          value={filters.tag}
          onChange={(event) => onChange({ ...filters, tag: event.target.value })}
        >
          <option value="">Any</option>
          {tags.map((tag) => (
            <option key={tag} value={tag}>
              {tag}
            </option>
          ))}
        </select>
      </label>
      {!hidesMature && (
        <label className="browse-sort">
          Mature{" "}
          <select
            value={filters.mature}
            onChange={(event) =>
              onChange({ ...filters, mature: event.target.value as Filters["mature"] })
            }
          >
            <option value="any">Shown</option>
            <option value="hide">Hidden</option>
            <option value="only">Only mature</option>
          </select>
        </label>
      )}
    </fieldset>
  );
}
