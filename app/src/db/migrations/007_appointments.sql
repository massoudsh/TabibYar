CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE appointments (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    clinician_id uuid NOT NULL REFERENCES clinicians(id) ON DELETE CASCADE,
    patient_id uuid NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
    status text NOT NULL CHECK (status IN ('waiting', 'removed', 'booked', 'cancelled', 'attended', 'no_show')),
    starts_at timestamptz,
    ends_at timestamptz,
    revision integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (CASE WHEN status IN ('waiting', 'removed')
        THEN starts_at IS NULL AND ends_at IS NULL
        ELSE starts_at IS NOT NULL AND ends_at IS NOT NULL AND ends_at > starts_at END),
    EXCLUDE USING gist (clinician_id WITH =, tstzrange(starts_at, ends_at, '[)') WITH &&)
        WHERE (status IN ('booked', 'attended')),
    EXCLUDE USING gist (patient_id WITH =, tstzrange(starts_at, ends_at, '[)') WITH &&)
        WHERE (status IN ('booked', 'attended'))
);

CREATE UNIQUE INDEX appointments_one_waiting ON appointments (clinician_id, patient_id) WHERE status = 'waiting';
CREATE INDEX appointments_agenda ON appointments (clinician_id, starts_at);
CREATE INDEX appointments_waitlist ON appointments (clinician_id, created_at, id) WHERE status = 'waiting';
CREATE INDEX appointments_patient ON appointments (patient_id);
