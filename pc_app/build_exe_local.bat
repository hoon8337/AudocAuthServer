@echo off
chcp 949 >nul
echo [AuDoc Auth Server v4.7.0] Windows EXE ∫ÙµÂ Ω√¿€...
python -m pip install --upgrade pyinstaller pywebview
pyinstaller --noconfirm --onefile --windowed --icon=audoc_auth.ico --name "AuDoc_Auth_Server_v4.7.0" AuDoc_Auth_Server_App.py
echo ∫ÙµÂ øœ∑·: dist\AuDoc_Auth_Server_v4.7.0.exe
pause
