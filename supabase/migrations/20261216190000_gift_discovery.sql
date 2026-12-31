-- Build an unpaid request from the stored profile. The normal queue still checks
-- positive interest, suppression, workspace, revision, retries and soundtrack.
alter function public.koi_prospect(text,jsonb) rename to prospect_before_discovery;
alter function public.prospect_before_discovery(text,jsonb) set schema koi_private;
revoke all on function koi_private.prospect_before_discovery(text,jsonb) from public,anon,authenticated;
create function public.koi_prospect(op text,p jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
 w uuid; candidate koi_private.prospect_candidates; profile_data jsonb; website text; kind text;
begin
 if op='queue' and p?'discovery' then raise sqlstate '42501'; end if;
 if op is distinct from 'generate' then return koi_private.prospect_before_discovery(op,p); end if;
 select workspace_id into strict w from public.koi_workspace_members where user_id=auth.uid();
 perform pg_advisory_xact_lock(hashtextextended(w::text,19));
 select * into candidate from koi_private.prospect_candidates where workspace_id=w and id=(p->>'id')::uuid for update;
 if not found or candidate.revision is distinct from (p->>'revision')::int then raise sqlstate 'PT409'; end if;
 profile_data:=candidate.profile;
 website:=trim(coalesce(nullif(profile_data->>'website',''),profile_data->>'web',''));
 if website='' or length(website)>1024 then raise sqlstate 'PT422'; end if;
 kind:=case when profile_data->>'product'='cubiko' or
   concat_ws(' ',profile_data->>'company',profile_data->>'observation',profile_data->>'category') ~* '(inmobiliari|real estate|propiedades|casa en venta|ficha [a-z]{1,4}[0-9]{2,})'
   and coalesce(profile_data->>'observation','') !~* '(mentoría|curso de|vehículo|autos nuevos)'
   then 'tour' else 'coach' end;
 return koi_private.prospect_before_discovery('queue',jsonb_build_object(
   'id',candidate.id,'revision',candidate.revision,'recipe',kind,'paid',false,'authorized',true,
   'inputs',jsonb_build_array(website),'discovery',jsonb_build_object(
     'company',left(coalesce(nullif(profile_data->>'company',''),profile_data->>'name',''),100),
     'observation',left(coalesce(profile_data->>'observation',''),500))));
exception when no_data_found or too_many_rows then raise sqlstate '42501';
end $$;
revoke all on function public.koi_prospect(text,jsonb) from public,anon;
grant execute on function public.koi_prospect(text,jsonb) to authenticated;
