-- Some db-tests connect as a role called "iso" (postgresql://iso@127.0.0.1:5544/crm_iso). Trust auth, throwaway database: no password.
CREATE ROLE iso LOGIN SUPERUSER;
