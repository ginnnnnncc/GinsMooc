import type { notice } from "./mooc"

type Response<T> = { status: number; data: T; msg?: string }
export interface ApiResponseType {
    checkTestExist: Response<{ existing: boolean }>
    selectQustion: Response<{
        choiceAns?: number[]
        completionAns?: Record<string, { title: string; stdAnswer: string | null }>
        homeworkAns?: Record<string, { answer: string | null }>
    }>
    getAnnouncement: Response<string>
    getNotice: Response<notice>
    getNewExamInfo: { code: number; result: { tid: number; questions: { optionDtos: { id: number }[] }[] } }
}
export interface ApiRequestType {
    checkTestExist: { params: { tid: number | string; type: "isExisting" }; data?: undefined }
    selectQustion: { params: { tid: number | string }; data?: { oidList?: number[]; titleList?: string[] } }
    getAnnouncement: { params?: undefined; data?: undefined }
    getNotice: { params: { version: string }; data?: undefined }
    getNewExamInfo: { params: { csrfKey: string }; data: { answerformId: number | string; examId: number | string } }
}
export type ApiKeyType = keyof ApiRequestType
