-- Bucket for finished media (Higgsfield videos/images) so links don't expire.
-- Public read: these are marketing assets meant to be posted.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('crewos-assets', 'crewos-assets', true, 524288000,
        array['video/mp4','video/quicktime','video/webm','image/png','image/jpeg','image/webp','image/gif','audio/mpeg','audio/wav'])
on conflict (id) do update set public = true, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;
