CREATE TABLE visit_output_templates (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    clinician_id UUID NOT NULL REFERENCES clinicians(id) ON DELETE CASCADE,
    label TEXT NOT NULL CHECK (char_length(label) BETWEEN 1 AND 80),
    checks TEXT[] NOT NULL CHECK (cardinality(checks) BETWEEN 1 AND 10),
    UNIQUE (clinician_id, label)
);
