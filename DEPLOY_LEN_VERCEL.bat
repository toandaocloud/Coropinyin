@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================================
echo   DEPLOY COROPINYIN LEN VERCEL (KHONG CON LOI PYTHON)
echo ============================================================
echo.
call npx vercel whoami >nul 2>&1
if errorlevel 1 (
    echo [Buoc 1] Dang dang nhap tai khoan Vercel cua ban...
    call npx vercel login
) else (
    echo [Buoc 1] Da dang nhap san tai khoan Vercel!
)
echo.
echo [Buoc 2] Dang day web len Vercel Production (--prod)...
call npx vercel link --project coropinyin --yes
call npx vercel --prod --yes
echo.
echo ============================================================
echo   HOAN TAT! Hay mo link Production o tren (hoac vao Vercel
echo   Dashboard -> Settings -> Domains de gan coropinyin.vercel.app)
echo ============================================================
pause
