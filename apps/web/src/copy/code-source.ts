export const CODE_SOURCE_COPY = {
  atLaunch: '启动时',
  unborn: '暂无提交',
  label: '代码来源',
  main: '项目主目录',
  workspace: (id: string) => `工作区 ${id.slice(0, 8)}`,
  branch: (name: string | null) => name ?? '分离的 HEAD',
  current: '当前对话',
  unavailable: '暂不可用',
  reselect: '原代码来源暂不可用，请重新选择。',
  unavailableList: '无法获取工作区列表，已保留原选择。',
  loading: '正在核对',
  field: (id: string) => `代码来自工作区 ${id.slice(0, 8)}`,
};
