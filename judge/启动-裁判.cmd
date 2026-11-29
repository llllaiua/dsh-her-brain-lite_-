@echo off
REM ============================================================
REM  群消息裁判（Qwen2.5-1.5B-Instruct，纯 CPU 跑，不占显存）
REM
REM  用法：
REM    1. 先按 judge\小模型说明.txt 下好模型
REM    2. 把下面的 MODEL 改成你的路径
REM    3. 双击本文件
REM    4. 在插件的 config 里打开 judge.enabled = true
REM
REM  想关：关掉这个黑窗口即可（或任务管理器结束 llama-server）
REM ============================================================

set MODEL=B:\DaMoXing\Qwen2.5-1.5B\qwen2.5-1.5b-instruct-q4_k_m.gguf
set LLAMA=C:\llama.cpp\llama-server.exe

REM 找不到就先改上面两行；下面这行只做提示
if not exist "%MODEL%" (
  echo [错误] 找不到模型文件：
  echo        %MODEL%
  echo        请先看 judge\小模型说明.txt 下载，并改本文件里的 MODEL
  pause
  exit /b 1
)
if not exist "%LLAMA%" (
  echo [错误] 找不到 llama-server.exe：
  echo        %LLAMA%
  echo        去 llama.cpp 的 release 页下载对应平台版本，改本文件里的 LLAMA
  pause
  exit /b 1
)

echo 启动裁判 http://127.0.0.1:8782 ...
"%LLAMA%" -m "%MODEL%" --host 127.0.0.1 --port 8782 -c 2048 -t 12 -ngl 0 --chat-template chatml
