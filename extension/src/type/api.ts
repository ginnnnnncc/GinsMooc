export type Identifier = number | string

type Response<T> = { status: number; data: T; msg?: string }
export interface ApiResponseType {
    checkTestExist: Response<{ existing: boolean }>
    selectQustion: Response<{
        choiceAns?: Identifier[]
        completionAns?: Record<string, { title?: string; stdAnswer: string }>
        homeworkAns?: Record<string, { answer: string }>
    }>
    getAnnouncement: Response<string>
    getNotice: Response<{ id: Identifier; content: string } | null>
    getNewExamInfo: { code: number; result: { tid: Identifier; questions: { optionDtos: { id: Identifier }[] }[] } }
}
export interface ApiRequestType {
    checkTestExist: { params: { tid: number | string; type: "isExisting" }; data?: undefined }
    selectQustion: { params: { tid: number | string }; data?: { oidList?: Identifier[]; titleList?: string[] } }
    getAnnouncement: { params?: undefined; data?: undefined }
    getNotice: { params: { version: string }; data?: undefined }
    getNewExamInfo: { params: { csrfKey: string }; data: { answerformId: number | string; examId: number | string } }
}
export type ApiKeyType = keyof ApiRequestType
