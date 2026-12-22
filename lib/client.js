/**
 * dsh-plugin-task-ledger — Client half (v0.3.0).
 *
 * One surface only: the composer "+" menu entry 「任务清单」 (command "tasks"),
 * which opens a popup listing every list in the global ledger. The task panel
 * above the composer is DSH's own native 任务 (todo_write) panel; the Host half
 * mirrors the ledger into native `todo/write` events so that panel shows the
 * same progress. No custom dock bar is registered.
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-task-ledger',
  factory: function (require) {
    var React = require('react')
    var h = React.createElement
    var module = { exports: {} }
    var exports = module.exports

    function isZh() {
      try {
        var lang = typeof navigator !== 'undefined' && navigator.language ? String(navigator.language) : 'zh'
        return !lang || lang.toLowerCase().indexOf('zh') === 0
      } catch (e) {
        return true
      }
    }
    function text(zh, en) {
      return isZh() ? zh : en
    }

    function TaskListIcon(props) {
      var size = (props && (props.size || props.width)) || 16
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('path', {
          d: 'M2.5 4.2l1 1 2-2.2M2.5 8.2l1 1 2-2.2M2.5 12.2l1 1 2-2.2',
          stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M7.6 4h5.9M7.6 8h5.9M7.6 12h5.9',
          stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round',
        }),
      )
    }

    function fetchSummary(signal) {
      return fetch('/task-ledger/api/summary', {
        method: 'GET', headers: { accept: 'application/json' }, signal: signal,
      }).then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status)
        return res.json()
      }).then(function (data) {
        if (!data || !Array.isArray(data.lists)) throw new Error('bad payload')
        return data
      })
    }

    function buildOptions(lists) {
      var order = { active: 0, completed: 1, stopped: 2 }
      var sorted = lists.slice().sort(function (a, b) {
        var da = order[a.status] == null ? 3 : order[a.status]
        var db = order[b.status] == null ? 3 : order[b.status]
        if (da !== db) return da - db
        return (b.updatedAt || 0) - (a.updatedAt || 0)
      })
      var firstActiveId = null
      for (var i = 0; i < sorted.length; i += 1) {
        if (sorted[i].status === 'active') { firstActiveId = sorted[i].id; break }
      }
      return sorted.map(function (list) {
        var preview = (list.items || []).map(function (item) {
          return (item.status === 'done' ? '✓ ' : '· ') + item.title
        }).slice(0, 4).join('  ')
        var groupLabel = list.status === 'active'
          ? text('进行中', 'Active')
          : list.status === 'completed' ? text('已完成', 'Completed') : text('已中止', 'Stopped')
        return {
          id: String(list.id),
          label: (list.done || 0) + '/' + (list.total || 0) + '  ' + list.title,
          detail: preview || (list.status === 'active' ? text('进行中', 'Active') : text('已结束', 'Ended')),
          group: { name: String(list.status || 'active'), label: groupLabel },
          active: list.id === firstActiveId,
        }
      })
    }

    /**
     * Flatten every pending item of every active list into one picker so a task
     * can be ticked off straight from the composer without typing a prompt.
     * Option id carries `listId\u0000itemTitle`, decoded by splitOptionId.
     */
    function buildPendingOptions(lists) {
      var out = []
      for (var i = 0; i < lists.length; i += 1) {
        var list = lists[i]
        if (!list || list.status !== 'active') continue
        var done = list.done || 0
        var total = list.total || 0
        var items = list.items || []
        for (var j = 0; j < items.length; j += 1) {
          var item = items[j]
          if (!item || item.status === 'done') continue
          out.push({
            id: String(list.id) + '\u0000' + String(item.title),
            label: String(item.title),
            detail: (done + '/' + total + '  ' + list.title) + (list.stale ? text('  ⏰ 停滞', '  ⏰ stale') : ''),
            group: { name: String(list.id), label: String(list.title) },
            active: true,
          })
        }
      }
      return out
    }

    function splitOptionId(id) {
      var raw = String(id == null ? '' : id)
      var at = raw.indexOf('\u0000')
      if (at === -1) return { listId: raw, item: '' }
      return { listId: raw.slice(0, at), item: raw.slice(at + 1) }
    }

    function postComplete(listId, item) {
      return fetch('/task-ledger/api/complete', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ listId: listId, item: item }),
      }).then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status)
        return res.json()
      })
    }

    exports.inject = ['commandUi']
    exports.apply = function (ctx) {
      try {
        ctx.effect(function () {
          return ctx.commandUi.register({
            name: 'tasks',
            label: function () { return text('任务清单', 'Task list') },
            description: function () { return text('查看全局任务清单与进度', 'View the global task list and progress') },
            icon: TaskListIcon,
            available: function () { return true },
            ui: {
              kind: 'popupSelect',
              searchMode: 'substring',
              searchLabels: function () {
                return {
                  placeholder: text('搜索任务清单…', 'Search task lists…'),
                  empty: text('还没有任务清单', 'No task lists yet'),
                  noResults: text('没有匹配项', 'No matches'),
                }
              },
              options: function (session, signal) {
                return fetchSummary(signal).then(function (data) { return buildOptions(data.lists) })
              },
              onSelect: function () { /* read-only overview; popup closes itself */ },
            },
          })
        }, 'task-ledger: tasks command')
        ctx.effect(function () {
          return ctx.commandUi.register({
            name: 'taskdone',
            label: function () { return text('完成条目', 'Complete item') },
            description: function () { return text('勾掉一个待办条目并汇报进度', 'Tick off a pending item and report progress') },
            icon: TaskListIcon,
            available: function () { return true },
            ui: {
              kind: 'popupSelect',
              searchMode: 'substring',
              searchLabels: function () {
                return {
                  placeholder: text('搜索待办条目…', 'Search pending items…'),
                  empty: text('没有进行中的条目', 'No pending items'),
                  noResults: text('没有匹配项', 'No matches'),
                }
              },
              options: function (session, signal) {
                return fetchSummary(signal).then(function (data) { return buildPendingOptions(data.lists) })
              },
              onSelect: function (option) {
                var picked = splitOptionId(option && (option.id || option.value))
                if (!picked.item) return undefined
                return postComplete(picked.listId, picked.item)
              },
            },
          })
        }, 'task-ledger: taskdone command')
      } catch (error) { /* menu unavailable in this build */ }
    }

    exports._internal = {
      buildOptions: buildOptions,
      buildPendingOptions: buildPendingOptions,
      splitOptionId: splitOptionId,
      TaskListIcon: TaskListIcon,
    }
    return module.exports
  },
})
