-- Where the voice starts and ends inside each recorded chunk (ms from the start of the audio file).
-- The app measures it from the mic level; `shorts` uses it to skip the quiet parts so the highlight has no long gaps.
-- Null for older lessons and for devices that give no mic level.

alter table public.lesson_utterances
  add column speech_start_ms integer,
  add column speech_end_ms   integer,
  add constraint lesson_utterances_speech_range_check
    check (
      (speech_start_ms is null) = (speech_end_ms is null)
      and (speech_start_ms is null or (speech_start_ms >= 0 and speech_end_ms > speech_start_ms))
    );
