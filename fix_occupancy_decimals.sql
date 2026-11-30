-- Fix: Volume tab occupancy % not saving.
-- occupancy was an integer column, so decimals like 27.41 were rejected.
-- This lets it hold values like 27.41 (0.00 to 100.00). Existing values are kept.
alter table public.daily_volume
  alter column occupancy type numeric(5,2)
  using occupancy::numeric(5,2);
