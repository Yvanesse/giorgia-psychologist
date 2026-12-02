import { NextResponse } from "next/server";

import { sendPatientAppointmentStatusNotification } from "@/lib/booking-email";
import { appointmentTimesOverlap, bookingSlotRange, isAllowedAdminBookingTime, isAllowedBookingDate } from "@/lib/booking-schedule";
import {
  createCalendarAppointment,
  deleteCalendarAppointment,
  getBusyPeriods,
  isGoogleCalendarConfigured,
  overlapsBusyPeriod,
} from "@/lib/google-calendar";
import { createClient } from "@/lib/supabase/server";

async function getAdminContext() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { response: NextResponse.json({ message: "Accesso non autorizzato." }, { status: 401 }) };
  }

  const { data: membership } = await supabase
    .from("admin_users")
    .select("user_id")
    .eq("user_id", user.id)
    .maybeSingle();

  if (!membership) {
    return { response: NextResponse.json({ message: "Accesso non autorizzato." }, { status: 403 }) };
  }

  return { supabase, user };
}

async function isRequestedSlotOccupied(
  supabase: Awaited<ReturnType<typeof createClient>>,
  id: string,
  date: string,
  time: string,
) {
  const { data, error } = await supabase
    .from("appointment_requests")
    .select("appointment_time")
    .eq("appointment_date", date)
    .in("status", ["new", "confirmed"])
    .neq("id", id);

  if (error) throw error;
  return (data ?? []).some((item) =>
    appointmentTimesOverlap(String(item.appointment_time), time),
  );
}

export async function GET() {
  try {
    const context = await getAdminContext();
    if ("response" in context) return context.response;

    const { data, error } = await context.supabase
      .from("appointment_requests")
      .select("id, mode, service_type, appointment_date, appointment_time, first_name, last_name, email, phone, status, google_event_id, created_at")
      .order("appointment_date", { ascending: true })
      .order("appointment_time", { ascending: true });

    if (error) throw error;

    return NextResponse.json({ items: data ?? [] });
  } catch {
    return NextResponse.json({ message: "Database non ancora disponibile." }, { status: 503 });
  }
}

export async function PATCH(request: Request) {
  let input: { id?: string; status?: "confirmed" | "cancelled" | "completed"; appointmentDate?: string; appointmentTime?: string };

  try {
    input = (await request.json()) as typeof input;
  } catch {
    return NextResponse.json({ message: "Richiesta non valida." }, { status: 400 });
  }

  const rescheduling = input.appointmentDate !== undefined || input.appointmentTime !== undefined;
  if (!input.id || (rescheduling
    ? (Boolean(input.status) || typeof input.appointmentDate !== "string" || typeof input.appointmentTime !== "string")
    : (!input.status || !["confirmed", "cancelled", "completed"].includes(input.status)))) {
    return NextResponse.json({ message: "Azione non valida." }, { status: 400 });
  }

  try {
    const context = await getAdminContext();
    if ("response" in context) return context.response;

    const { data: appointment, error: appointmentError } = await context.supabase
      .from("appointment_requests")
      .select("id, mode, service_type, appointment_date, appointment_time, first_name, last_name, email, phone, status, google_event_id")
      .eq("id", input.id)
      .maybeSingle();

    if (appointmentError) throw appointmentError;
    if (!appointment) {
      return NextResponse.json({ message: "Appuntamento non trovato." }, { status: 404 });
    }

    if (rescheduling) {
      if (appointment.status !== "new") {
        return NextResponse.json({ message: "Puoi modificare solo le richieste non ancora confermate." }, { status: 409 });
      }

      const date = input.appointmentDate!;
      const time = input.appointmentTime!;
      const parsedDate = new Date(`${date}T12:00:00Z`);
      const validDate = /^\d{4}-\d{2}-\d{2}$/.test(date) &&
        !Number.isNaN(parsedDate.getTime()) &&
        parsedDate.toISOString().slice(0, 10) === date &&
        isAllowedBookingDate(date);

      if (!validDate || !isAllowedAdminBookingTime(time)) {
        return NextResponse.json({ message: "Scegli una data feriale e un orario tra le 09:00 e le 20:00, a intervalli di 30 minuti." }, { status: 400 });
      }

      const { start, end } = bookingSlotRange(date, time);
      if (start <= new Date()) {
        return NextResponse.json({ message: "Seleziona una data e un orario futuri." }, { status: 400 });
      }

      if (await isRequestedSlotOccupied(context.supabase, appointment.id, date, time)) {
        return NextResponse.json({ message: "L'orario si sovrappone a un'altra richiesta o seduta già presente." }, { status: 409 });
      }

      if (isGoogleCalendarConfigured()) {
        const busy = await getBusyPeriods(start.toISOString(), end.toISOString());
        if (overlapsBusyPeriod(start, end, busy)) {
          return NextResponse.json({ message: "Il nuovo orario risulta occupato su Google Calendar." }, { status: 409 });
        }
      }

      const { data, error } = await context.supabase
        .from("appointment_requests")
        .update({ appointment_date: date, appointment_time: time })
        .eq("id", appointment.id)
        .eq("status", "new")
        .select("id, mode, service_type, appointment_date, appointment_time, first_name, last_name, email, phone, status, google_event_id, created_at")
        .maybeSingle();

      if (error?.code === "23505") {
        return NextResponse.json({ message: "Questo orario è stato appena occupato da un'altra richiesta." }, { status: 409 });
      }
      if (error) throw error;
      if (!data) {
        return NextResponse.json({ message: "La richiesta è stata già modificata o confermata. Aggiorna la dashboard." }, { status: 409 });
      }
      return NextResponse.json({ item: data });
    }

    if (input.status === "confirmed") {
      if (appointment.status === "confirmed" && appointment.google_event_id) {
        return NextResponse.json({ item: appointment });
      }

      if (!isGoogleCalendarConfigured()) {
        return NextResponse.json(
          { message: "Google Calendar non è ancora configurato." },
          { status: 409 },
        );
      }

      const time = String(appointment.appointment_time).slice(0, 5);
      if (await isRequestedSlotOccupied(context.supabase, appointment.id, appointment.appointment_date, time)) {
        return NextResponse.json(
          { message: "L'orario si sovrappone a un'altra richiesta. Controlla prima di confermare." },
          { status: 409 },
        );
      }

      const { start, end } = bookingSlotRange(appointment.appointment_date, time);
      const busy = await getBusyPeriods(start.toISOString(), end.toISOString());

      if (overlapsBusyPeriod(start, end, busy)) {
        return NextResponse.json(
          { message: "Questo orario risulta ora occupato su Google Calendar." },
          { status: 409 },
        );
      }

      const googleEventId = await createCalendarAppointment({
        appointmentId: appointment.id,
        start: start.toISOString(),
        end: end.toISOString(),
        mode: appointment.mode,
        serviceType: appointment.service_type,
      });

      const { data, error } = await context.supabase
        .from("appointment_requests")
        .update({ status: "confirmed", google_event_id: googleEventId })
        .eq("id", appointment.id)
        .select("id, mode, service_type, appointment_date, appointment_time, first_name, last_name, email, phone, status, google_event_id, created_at")
        .single();

      if (error) {
        await deleteCalendarAppointment(googleEventId).catch(() => undefined);
        throw error;
      }

      const patientNotification = await sendPatientAppointmentStatusNotification({
        status: "confirmed",
        mode: data.mode,
        serviceType: data.service_type,
        date: data.appointment_date,
        time: String(data.appointment_time).slice(0, 5),
        firstName: data.first_name,
        email: data.email,
      }).catch(() => ({ configured: true, sent: false }));

      return NextResponse.json({
        item: data,
        patientNotificationSent: patientNotification.sent,
        patientNotificationConfigured: patientNotification.configured,
      });
    }

    if (input.status === "cancelled" && appointment.google_event_id) {
      if (!isGoogleCalendarConfigured()) {
        return NextResponse.json(
          { message: "Google Calendar non è disponibile per rimuovere l’evento." },
          { status: 409 },
        );
      }

      await deleteCalendarAppointment(appointment.google_event_id);
    }

    const { data, error } = await context.supabase
      .from("appointment_requests")
      .update({
        status: input.status,
        google_event_id: input.status === "cancelled" ? null : appointment.google_event_id,
      })
      .eq("id", appointment.id)
      .select("id, mode, service_type, appointment_date, appointment_time, first_name, last_name, email, phone, status, google_event_id, created_at")
      .single();

    if (error) throw error;

    if (input.status === "cancelled") {
      const patientNotification = await sendPatientAppointmentStatusNotification({
        status: "cancelled",
        mode: data.mode,
        serviceType: data.service_type,
        date: data.appointment_date,
        time: String(data.appointment_time).slice(0, 5),
        firstName: data.first_name,
        email: data.email,
      }).catch(() => ({ configured: true, sent: false }));

      return NextResponse.json({
        item: data,
        patientNotificationSent: patientNotification.sent,
        patientNotificationConfigured: patientNotification.configured,
      });
    }

    return NextResponse.json({ item: data });
  } catch {
    return NextResponse.json(
      { message: "Non è stato possibile aggiornare l’appuntamento." },
      { status: 500 },
    );
  }
}
