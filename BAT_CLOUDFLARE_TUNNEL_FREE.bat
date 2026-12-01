@echo off
chcp 65001 >nul
echo ====================================================================
echo   SERVER MIEN PHI VO HAN CHO 1000+ USER (CLOUDFLARE TUNNEL) - v4
echo ====================================================================
echo Yeu cau: Server local cua ban (127.0.0.1:8765) dang bat.
echo.
where cloudflared >nul 2>&1
if errorlevel 1 (
    echo Dang tai cloudflared (chinh chu Cloudflare, chi 1 lan dau)...
    winget install --id Cloudflare.cloudflared -e --accept-source-agreements --accept-package-agreements
)
echo.
echo ====================================================================
echo   HAY COPY DUONG LINK https://xxxx.trycloudflare.com HIEN RA BEN DUOI
echo   ROI DAN VAO VERCEL -> Settings -> Environment Variables:
echo     Key:   CUSTOM_TRANSCRIPT_BACKEND_URL
echo     Value: https://xxxx.trycloudflare.com
echo   (Neu da co link HuggingFace thi them vao sau dau phay ",")
echo   Sau do vao tab Deployments -> Redeploy.
echo.
echo   LUU Y: Link nay DOI moi lan chay lai file BAT nay.
echo   Cua so nay phai LUON MO thi server moi chay. Neu duong ham dut,
echo   file BAT se tu dong chay lai sau 5 giay (link se doi theo).
echo ====================================================================
echo.
:RESTART
cloudflared tunnel --url http://127.0.0.1:8765
echo.
echo Duong ham vua dut. Tu dong chay lai sau 5 giay...
timeout /t 5 /nobreak >nul
goto RESTART
