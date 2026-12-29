// Served by the existing same-origin admin script endpoint under the admin CSP.
export const commentRunnerAdminScript = `
(() => {
  const form = document.getElementById('comment-sync-form');
  const button = form && form.querySelector('button[type="submit"]');
  const progress = document.getElementById('comment-sync-progress');
  if (!form || !button || !progress) return;
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    button.disabled = true;
    const csrf = form.querySelector('input[name="csrf"]').value;
    const commentColumn = form.querySelector('select[name="commentColumn"]').value;
    try {
      progress.textContent = '正在提交 GitHub Actions…';
      const response = await fetch('/api/admin/comment-sync', { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': csrf }, body: JSON.stringify({ commentColumn }) });
      const result = await response.json();
      if (!response.ok || result.status !== 'queued') throw new Error(result.error || response.statusText || '提交失败');
      progress.textContent = '已提交，等待 Runner 启动。';
      const link = document.createElement('a');
      link.href = result.workflowUrl; link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = ' 查看运行记录';
      progress.appendChild(link);
      const started = Date.now();
      const poll = async () => {
        if (Date.now() - started > 15 * 60 * 1000) { button.disabled = false; return; }
        try {
          const statusResponse = await fetch('/api/admin/comment-runner/status?requestId=' + encodeURIComponent(result.requestId));
          if (!statusResponse.ok) throw new Error('运行状态暂不可用');
          const run = await statusResponse.json();
          if (run.url) { link.href = run.url; link.textContent = ' 查看本次运行'; }
          progress.firstChild.textContent = 'Runner：' + String(run.status) + (run.conclusion ? ' / ' + String(run.conclusion) : '') + '。';
          if (run.status === 'completed') { button.disabled = false; return; }
        } catch { progress.firstChild.textContent = '运行状态暂不可用，请查看运行记录。'; button.disabled = false; return; }
        window.setTimeout(poll, 10000);
      };
      window.setTimeout(poll, 3000);
    } catch (error) {
      progress.textContent = '提交失败：' + String(error && error.message ? error.message : error);
      button.disabled = false;
    }
  });
})();`;
