from pathlib import Path
import subprocess, time

# Runs only in a disposable network-isolated PostgreSQL container.
root = Path(__file__).resolve().parents[1]
base = (root / 'supabase/migrations/20261006033300_supplier_stock_accuracy.sql').read_text()
compat = (root / 'supabase/migrations/20261006034116_stock_schema_compatibility.sql').read_text()
current = (root / 'supabase/migrations/20261219000000_stock_pool_identity_freshness.sql').read_text()
defs = base[base.index('CREATE OR REPLACE FUNCTION private.stock_supplier_key'):base.index('CREATE OR REPLACE FUNCTION private.assert_reservation_capacity')]
capacity = compat[compat.index('CREATE OR REPLACE FUNCTION private.assert_reservation_capacity'):compat.index('CREATE OR REPLACE FUNCTION private.get_supplier_stock_allocations')]
container_id = subprocess.check_output(['docker','run','-d','--rm','--network','none','-e','POSTGRES_HOST_AUTH_METHOD=trust','postgres:17-alpine'],text=True).strip()
def psql(sql, check=True):
    result = subprocess.run(['docker','exec','-i',container_id,'psql','-X','-q','-v','ON_ERROR_STOP=1','-U','postgres','-d','postgres','-A','-t'],input=sql,text=True,capture_output=True)
    if check and result.returncode: raise RuntimeError(result.stderr)
    return result
try:
    for _ in range(80):
        if subprocess.run(['docker','exec',container_id,'psql','-U','postgres','-d','postgres','-c','SELECT 1'],capture_output=True).returncode == 0:
            time.sleep(1)
            if subprocess.run(['docker','exec',container_id,'pg_isready','-U','postgres'],capture_output=True).returncode == 0: break
        time.sleep(.25)
    else: raise RuntimeError('Isolated PostgreSQL did not start')
    setup = '''
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE SCHEMA private;
    CREATE TABLE public.suppliers(id uuid PRIMARY KEY,name text);
    CREATE TABLE public.items(id uuid PRIMARY KEY,sku text,name text);
    CREATE TABLE public.supplier_product_map(id uuid PRIMARY KEY,product_id uuid,supplier_id uuid,supplier_sku text,supplier_customer_stock_code text,mapping_status text,manual_override boolean,match_priority int,pack_conversion_factor numeric);
    CREATE TABLE public.stock_snapshots(id uuid PRIMARY KEY,supplier_id uuid,supplier_sku text,source_supplier_sku text,product_name text,customer_stock_code_raw text,customer_stock_code_norm text,snapshot_date timestamptz,available_qty numeric,stock_on_hand numeric,stock_type text);
    CREATE TABLE public.po_requests(id uuid PRIMARY KEY,status text,supplier_id uuid,concur_po_number text,concur_request_number text,reservation_expires_at timestamptz,approved_at timestamptz,request_date timestamptz,concur_linked_at timestamptz);
    CREATE TABLE public.po_lines(id uuid PRIMARY KEY,po_request_id uuid,item_id uuid,sku text,quantity_ordered numeric,quantity_received numeric,is_force_closed boolean,concur_po_number text);
    ''' + defs + current + capacity + '''
    INSERT INTO suppliers VALUES ('00000000-0000-4000-8000-000000000001','Simba');
    INSERT INTO items VALUES ('00000000-0000-4000-8000-000000000002','ITEM','Bath robe');
    INSERT INTO supplier_product_map VALUES ('00000000-0000-4000-8000-000000000003','00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000001','POOL','ITEM','CONFIRMED',false,1,1);
    INSERT INTO stock_snapshots VALUES ('00000000-0000-4000-8000-000000000004','00000000-0000-4000-8000-000000000001','POOL','POOL','Renamed bath robe','ITEM',NULL,'2026-12-14',100,100,NULL);
    INSERT INTO po_requests(id,status,supplier_id,concur_request_number) VALUES ('00000000-0000-4000-8000-000000000005','CANCELLED','00000000-0000-4000-8000-000000000001',NULL),('00000000-0000-4000-8000-000000000006','CANCELLED','00000000-0000-4000-8000-000000000001',NULL);
    INSERT INTO po_lines VALUES ('00000000-0000-4000-8000-000000000007','00000000-0000-4000-8000-000000000005','00000000-0000-4000-8000-000000000002','ITEM',70,0,false,NULL),('00000000-0000-4000-8000-000000000008','00000000-0000-4000-8000-000000000006','00000000-0000-4000-8000-000000000002','ITEM',70,0,false,NULL);
    '''
    psql(setup)
    first_sql = "BEGIN; SELECT private.assert_reservation_capacity('00000000-0000-4000-8000-000000000005'); UPDATE po_requests SET status='APPROVED_PENDING_CONCUR',concur_request_number='PR-SYNTHETIC' WHERE id='00000000-0000-4000-8000-000000000005'; SELECT pg_sleep(2); COMMIT;"
    first = subprocess.Popen(['docker','exec','-i',container_id,'psql','-X','-q','-v','ON_ERROR_STOP=1','-U','postgres','-d','postgres'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
    first.stdin.write(first_sql); first.stdin.close()
    for _ in range(40):
        if psql("SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND granted;").stdout.strip() == '1': break
        time.sleep(.05)
    else: raise RuntimeError('First transaction did not acquire supplier lock')
    second = psql("BEGIN; SELECT private.assert_reservation_capacity('00000000-0000-4000-8000-000000000006'); UPDATE po_requests SET status='APPROVED_PENDING_CONCUR',concur_request_number='PR-SYNTHETIC' WHERE id='00000000-0000-4000-8000-000000000006'; COMMIT;",check=False)
    first.wait(timeout=10)
    assert first.returncode == 0, first.stderr.read()
    assert second.returncode != 0 and 'Insufficient supplier stock' in second.stderr, second.stderr
    status = psql("SELECT string_agg(status,',' ORDER BY id) FROM po_requests;").stdout.strip()
    assert status == 'APPROVED_PENDING_CONCUR,CANCELLED', status
    print('PASS independent overlapping transactions serialize; one hold wins, one rejected with no transition')
finally:
    subprocess.run(['docker','stop',container_id],capture_output=True,check=False,timeout=20)
