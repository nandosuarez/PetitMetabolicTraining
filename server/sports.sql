do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'app_users'::regclass
    and conname = 'app_users_role_check' and pg_get_constraintdef(oid) like '%atleta%'
    and pg_get_constraintdef(oid) like '%programador%') then
    alter table app_users drop constraint if exists app_users_role_check;
    alter table app_users add constraint app_users_role_check
      check (role in ('administrador','asistente_operativo','contador','atleta','entrenador','programador'));
  end if;
end $$;

alter table athletes add column if not exists user_id bigint references app_users(id);
alter table athletes
  add column if not exists wodbuster_id text,
  add column if not exists classification text not null default 'Normal'
    check (classification in ('Normal','HYROX','Fútbol'));
create unique index if not exists athletes_wodbuster_key on athletes(wodbuster_id)
  where wodbuster_id is not null;
create unique index if not exists athlete_user_key on athletes(user_id) where user_id is not null;

create table if not exists sport_roster (
  coach_id bigint not null references app_users(id),
  athlete_id bigint not null references athletes(id),
  sport text not null check (sport in ('HYROX','Fútbol')),
  primary key (coach_id, athlete_id, sport)
);

alter table class_programs
  add column if not exists sport text check (sport in ('HYROX','Fútbol')),
  add column if not exists coach_id bigint references app_users(id);
alter table class_program_items
  add column if not exists sport_plan jsonb not null default '{}'::jsonb;
alter table class_program_enrollments
  add column if not exists sport_status text not null default 'draft'
    check (sport_status in ('draft','submitted','returned','approved')),
  add column if not exists review_note text not null default '',
  add column if not exists reviewed_by bigint references app_users(id),
  add column if not exists reviewed_at timestamptz,
  add column if not exists sport_revision integer not null default 0;
alter table class_program_enrollment_results
  add column if not exists repetitions integer check (repetitions >= 0),
  add column if not exists skipped boolean not null default false;
create index if not exists sport_athlete_enrollments on class_program_enrollments(athlete_id);

create table if not exists hyrox_assessments (
  id bigserial primary key,
  athlete_id bigint not null references athletes(id),
  marks jsonb not null default '{}',
  status text not null check (status in ('draft','submitted','returned','approved')),
  revision integer not null default 1,
  review_note text not null default '',
  reviewed_by bigint references app_users(id),
  approved_at timestamptz,
  updated_at timestamptz not null default now()
);
create unique index if not exists hyrox_open_assessment on hyrox_assessments(athlete_id)
  where status <> 'approved';
create index if not exists hyrox_athlete_history on hyrox_assessments(athlete_id, id desc);
alter table class_program_enrollments add column if not exists hyrox_targets jsonb not null default '{}';
