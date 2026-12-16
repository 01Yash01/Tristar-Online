/**
 * Refreshes the delivery dates that Liquid rendered, because a cached page can be a day old.
 * Counts business days (Monday to Friday) from the shopper's today; public holidays are not skipped.
 * A date is rewritten only when the shopper's day differs from the rendered one. With the block's
 * "Before Christmas" setting, a tile whose latest date is on or before 24 December says so.
 */
class DeliveryEstimate extends HTMLElement {
  connectedCallback() {
    const names = createNames(this.dataset.locale);
    const today = new Date();
    const { arrives, beforeChristmas } = this.dataset;

    for (const option of this.querySelectorAll('[data-delivery-option]')) {
      if (!(option instanceof HTMLElement)) continue;

      const minDays = Number(option.dataset.minDays);
      const maxDays = Number(option.dataset.maxDays);
      const start = option.querySelector('[data-delivery-start]');
      const end = option.querySelector('[data-delivery-end]');

      if (!(end instanceof HTMLTimeElement)) continue;
      if (!Number.isInteger(minDays) || !Number.isInteger(maxDays) || minDays < 1 || maxDays < minDays) continue;

      const endDate = addBusinessDays(today, maxDays);
      update(end, endDate, true, names);

      if (arrives && beforeChristmas) {
        const isBeforeChristmas = endDate.getMonth() === 11 && endDate.getDate() <= 24;
        const when = option.querySelector('.delivery-estimate__when');

        if (when && option.classList.contains(CHRISTMAS_CLASS) !== isBeforeChristmas) {
          option.classList.toggle(CHRISTMAS_CLASS, isBeforeChristmas);
          when.textContent = isBeforeChristmas ? beforeChristmas : arrives;
        }
      }

      if (start instanceof HTMLTimeElement) {
        const startDate = addBusinessDays(today, minDays);
        const sameMonth =
          startDate.getMonth() === endDate.getMonth() && startDate.getFullYear() === endDate.getFullYear();
        update(start, startDate, !sameMonth, names);
      }
    }
  }
}

const CHRISTMAS_CLASS = 'delivery-estimate__option--before-christmas';

/**
 * @typedef {object} DateNames
 * @property {Intl.DateTimeFormat} weekday - Short weekday names, such as `Fri`.
 * @property {Intl.DateTimeFormat} month - Short month names, such as `Dec`.
 */

/**
 * @param {string | undefined} locale - A locale such as `en-AU`.
 * @returns {DateNames}
 */
function createNames(locale) {
  try {
    return {
      weekday: new Intl.DateTimeFormat(locale, { weekday: 'short' }),
      month: new Intl.DateTimeFormat(locale, { month: 'short' }),
    };
  } catch {
    return {
      weekday: new Intl.DateTimeFormat(undefined, { weekday: 'short' }),
      month: new Intl.DateTimeFormat(undefined, { month: 'short' }),
    };
  }
}

/**
 * @param {Date} from - The day to count from.
 * @param {number} days - The number of business days to add.
 * @returns {Date}
 */
function addBusinessDays(from, days) {
  const date = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  let added = 0;

  while (added < days) {
    date.setDate(date.getDate() + 1);
    const weekday = date.getDay();
    if (weekday !== 0 && weekday !== 6) added += 1;
  }

  return date;
}

/**
 * Shows a date as `Fri 18` or `Fri 18 Dec`, matching the Liquid format.
 * @param {HTMLTimeElement} element - The element to update.
 * @param {Date} date - The date to show.
 * @param {boolean} withMonth - Whether to add the month.
 * @param {DateNames} names - The weekday and month formats.
 */
function update(element, date, withMonth, names) {
  const pad = (/** @type {number} */ value) => String(value).padStart(2, '0');
  const isoDate = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

  if (element.dateTime === isoDate) return;

  const month = withMonth ? ` ${names.month.format(date)}` : '';
  element.dateTime = isoDate;
  element.textContent = `${names.weekday.format(date)} ${date.getDate()}${month}`;
}

if (!customElements.get('delivery-estimate')) {
  customElements.define('delivery-estimate', DeliveryEstimate);
}
