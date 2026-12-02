export const BOOKING_TIME_ZONE = "Europe/Rome";

const BOOKING_SLOTS: readonly string[] = [
  "09:00",
  "10:00",
  "11:00",
  "12:00",
  "13:00",
  "15:00",
  "16:00",
  "17:00",
  "18:00",
  "19:00",
  "20:00",
];

export function getBookingSlots() {
  return [...BOOKING_SLOTS];
}

export function getBookingDurationMinutes() {
  const parsed = Number(process.env.BOOKING_DURATION_MINUTES ?? "55");
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 240 ? parsed : 55;
}

function timeZoneOffsetMs(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);

  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const asUtc = Date.UTC(
    Number(values.year),
    Number(values.month) - 1,
    Number(values.day),
    Number(values.hour),
    Number(values.minute),
    Number(values.second),
  );

  return asUtc - date.getTime();
}

export function bookingSlotToDate(date: string, time: string) {
  const guess = new Date(`${date}T${time}:00Z`);
  const firstOffset = timeZoneOffsetMs(guess, BOOKING_TIME_ZONE);
  let result = new Date(guess.getTime() - firstOffset);
  const secondOffset = timeZoneOffsetMs(result, BOOKING_TIME_ZONE);

  if (secondOffset !== firstOffset) {
    result = new Date(guess.getTime() - secondOffset);
  }

  return result;
}

export function bookingSlotRange(date: string, time: string) {
  const start = bookingSlotToDate(date, time);
  const end = new Date(start.getTime() + getBookingDurationMinutes() * 60_000);
  return { start, end };
}

export function isAllowedBookingDate(date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;

  const localNoon = new Date(`${date}T12:00:00`);
  if (Number.isNaN(localNoon.getTime())) return false;

  const weekday = localNoon.getDay();
  return weekday !== 0 && weekday !== 6;
}

export function isAllowedBookingTime(time: string) {
  return getBookingSlots().includes(time);
}

/** Accept half-hour starts negotiated directly by the admin, including 17:30. */
export function isAllowedAdminBookingTime(time: string) {
  if (!/^\d{2}:\d{2}$/.test(time)) return false;
  const [hours, minutes] = time.split(":").map(Number);
  const totalMinutes = hours * 60 + minutes;
  return totalMinutes >= 9 * 60 && totalMinutes <= 20 * 60 && (minutes === 0 || minutes === 30);
}

/** Check overlap for bookings on the same local calendar date. */
export function appointmentTimesOverlap(first: string, second: string) {
  const toMinutes = (time: string) => {
    const [hours, minutes] = time.slice(0, 5).split(":").map(Number);
    return hours * 60 + minutes;
  };
  const firstStart = toMinutes(first);
  const secondStart = toMinutes(second);
  const duration = getBookingDurationMinutes();
  return firstStart < secondStart + duration && secondStart < firstStart + duration;
}
