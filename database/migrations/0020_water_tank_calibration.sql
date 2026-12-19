-- Persistent backend-owned HC-SR04 profile, adaptive bounds and alert state.
-- The API still verifies account and reporting-board ownership against sensors
-- before reading or writing these rows; clients never supply calibration values.
CREATE TABLE public.water_tank_calibrations (
  sensor_id uuid NOT NULL,
  account_id uuid NOT NULL,
  board_instance_id uuid NOT NULL,
  tank_config jsonb DEFAULT '{}'::jsonb NOT NULL,
  calibration jsonb DEFAULT '{}'::jsonb NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT water_tank_calibrations_pkey PRIMARY KEY (sensor_id),
  CONSTRAINT water_tank_calibrations_sensor_fkey FOREIGN KEY (sensor_id) REFERENCES public.sensors(id) ON DELETE CASCADE,
  CONSTRAINT water_tank_calibrations_account_fkey FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE CASCADE,
  CONSTRAINT water_tank_calibrations_board_fkey FOREIGN KEY (board_instance_id) REFERENCES public.board_instances(id) ON DELETE CASCADE
);

CREATE INDEX idx_water_tank_calibrations_account
  ON public.water_tank_calibrations USING btree (account_id, board_instance_id);
